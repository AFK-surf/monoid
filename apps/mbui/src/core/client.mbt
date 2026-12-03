// One UI client of the still.fail core, over whatever carries the protocol's JSON:
// `{id, call, params}` and `{id, subscribe, keyed, from?}` out; `{id, ok|error}`, `{id, value}`, `{id, delta}`,
// `{id, delta, from}` and `{fatal}` in; a topic whose value is kept to ask with again (Client::keep) is let go of with
// `{id, unsubscribe, keep}`, answered `{id, v}`, and asked again with `{id, subscribe, have}`, answered `{id, same}` where
// its value is still the one kept, `{id, delta, kept}` what changed from it where it is not (client/core-ts protocol.ts). Each subscription keeps its topic's current value, deltas applied (delta.mbt), and a version that
// changes with every message for it, so a view can tell what changed since its last frame without comparing values;
// and a signal of its changes (mbui/signals) set as each comes, and as it ends: what reads the topic in a computed
// follows it from here, the core's change pushed on to it, not looked for as it is read.
// The client is the UI thread's: messages come to `receive` in order on it (native.mbt drains the engine's queue).

///|
/// A subscription to a topic: `value` is its whole current value (None until the first, and after an error until the
/// next value), `error` the core's error for it while it could not be read, `version` changes with each message.
/// `changes` is set with each message too, and once more as it ends (unsubscribed, the client reset): what read it
/// reads the topic again then, from the subscription asked anew.
pub struct Sub {
  mut id : Int
  topic : Json
  mut value : Json?
  mut error : Json?
  mut version : Int
  /// told by the core, while it has no value, that its value waits on a station: none of what it shows is on the device
  /// (core-ts store.ts `waits`), not the core still reading it
  mut waiting : Bool
  priv key : String
  /// The lookup key; `key` remains the JSON text used to describe the subscription in waits.
  priv look : String
  changes : @signals.Signal[Int]
  /// A legacy untracked read holds this topic until it explicitly leaves.
  priv mut manual : Bool
  /// A caller directly holds the Sub itself until it explicitly unsubscribes.
  priv mut direct : Bool
  /// A signal or legacy holder asked to release it when no reader remains.
  priv mut retiring : Bool
  /// The core generation that produced the value currently kept in this subscription.
  priv mut value_generation : Int
  /// Asked as more of what another of its subscriptions has (`from_of`), till its first value: that one's id, its
  /// first value coming as what changed from that one's (the core's store.ts `#firstFrom`), not the whole of it again.
  priv mut from : Int?
  /// Let go of while one asked from it waits for its first value: kept till then, as the core's delta to it reads it,
  /// its readers told it ended. Or let go of keeping its value (`keeping`).
  priv mut ending : Bool
  /// Let go of with `keep` (Client::keep), till the core's `{id, v}`: what comes for it before that is applied still,
  /// that answer being its last message, so what is kept is the value `v` is the version of.
  priv mut keeping : Bool
  /// Shown at once as asked again, before the core's first answer (Client::show_kept): the value kept that it was asked
  /// with (`have`), what the core's `same` or `{delta, kept}` reads, the one kept being forgotten since or not. None
  /// where it was asked with none (shown from one still being let go of, its version not said yet).
  priv mut held : Json?
  /// its keyed lists mirrored by key as it changes (Sub::keyed), by their field
  priv lists : Map[String, KeyedField]
  /// what the message it took last did to its value: its ops (a `delta` applied to the value it held), or none (taken
  /// whole, or as what changed from a value it did not hold): what its keyed lists take
  priv mut told : Array[Json]?
  /// What came for it while it is let go of (`ending`), not read yet (Client::later): read as what it holds is first
  /// read (Sub::catch_up), or, its value kept, as what is kept is (Client::kept_of). None: nothing waits so.
  priv mut later : Later?
  /// Connection instance and scoped authorization/vault generations when this Sub was subscribed or last updated.
  priv mut sub_conn : Int64
  priv mut sub_auth_gen : Int
  priv mut sub_vault_gen : Int
  /// Set when an authorization or vault lock boundary invalidated this Sub; blocks late writes to value/later/kept.
  priv mut gen_expired : Bool
  /// Set by local `mask_scope` until a strictly newer generation arrives or a boundary clears it.
  priv mut masked : Bool
  priv mut masked_auth_gen : Int
  priv mut masked_vault_gen : Int
}

///|
/// Scope of an authorization or vault lock generation boundary.
pub(all) enum AuthScope {
  Global
  Workspace(String)
  Vault(String, String)
  VaultWorkspace(String)
  VaultAll
}

///|
fn topic_workspace(topic : Json) -> String? {
  match topic {
    Object(m) =>
      match m.get("workspace") {
        Some(String(w)) if w.length() > 0 => Some(w)
        _ =>
          match m.get("scope") {
            Some(String(s)) if s.length() > 0 => Some(s)
            _ =>
              match m.get("station") {
                Some(String(st)) if st.length() > 0 =>
                  match st.find("/") {
                    Some(i) => Some(st[:i].to_owned())
                    None => Some(st)
                  }
                _ => None
              }
          }
      }
    _ => None
  }
}

///|
fn topic_vault(topic : Json) -> String? {
  match topic {
    Object(m) =>
      match m.get("vault") {
        Some(String(v)) if v.length() > 0 => Some(v)
        _ => None
      }
    _ => None
  }
}

///|
fn is_device_global_topic(name : String) -> Bool {
  match name {
    "releases" | "fonts" | "changelog" | "prefs" | "doing" | "adbShare" | "link" | "connection" | "way" | "net" => true
    _ => false
  }
}

///|
/// Whether `topic` is affected by an authorization/vault boundary of `scope`.
pub fn topic_matches_scope(topic : Json, scope : AuthScope) -> Bool {
  topic_matches_scope_with(topic, scope, is_device_global_topic)
}

///|
/// Prune only `ws` out of a cached `workspaces` snapshot (`Array[AccountWorkspaces]`) so invalidating an unrelated
/// workspace never wipes the currently active workspace out of `workspace_in_view` (preventing `shell_is` from
/// flashing to `Reading` and tearing down the nav renderer / parked pools). Returns `None` if no workspaces remain.
fn prune_workspace_from_workspaces_json(v : Json?, ws : String) -> Json? {
  match v {
    Some(Array(accounts)) => {
      let out : Array[Json] = []
      let mut remaining = 0
      for a in accounts {
        match a {
          Object(m) => {
            let next_m = m.copy()
            match m.get("workspaces") {
              Some(Array(list)) => {
                let kept : Array[Json] = []
                for w in list {
                  let id = match w {
                    Object(wm) =>
                      match wm.get("id") {
                        Some(String(s)) => s
                        _ => ""
                      }
                    _ => ""
                  }
                  if id != ws {
                    kept.push(w)
                    remaining += 1
                  }
                }
                next_m["workspaces"] = Json::array(kept)
              }
              _ => ()
            }
            match m.get("ownedWorkspaces") {
              Some(Array(owned)) => {
                let kept_owned : Array[Json] = []
                for item in owned {
                  match item {
                    String(id) if id == ws => ()
                    _ => kept_owned.push(item)
                  }
                }
                next_m["ownedWorkspaces"] = Json::array(kept_owned)
              }
              _ => ()
            }
            out.push(Json::object(next_m))
          }
          other => out.push(other)
        }
      }
      if remaining > 0 {
        Some(Json::array(out))
      } else {
        None
      }
    }
    _ => None
  }
}

///|
/// Parameter-map variant of `topic_matches_scope`, used by `@sfbase.invalidate_auth_scope`.
pub fn topic_matches_scope_params(name : String, params : Map[String, Json], scope : AuthScope) -> Bool {
  topic_matches_scope_with(topic_json(name, params), scope, client.device_global_policy)
}

///|
fn is_workspace_aggregate_topic(topic : Json) -> Bool {
  let name = topic_name(topic)
  if name == "workspaces" || name == "lockPrompts" || name == "downloads" {
    return true
  }
  if name == "usage" || name == "usageWorkload" || name == "agentRates" {
    match topic {
      Object(m) =>
        match m.get("scope") {
          Some(String("*")) => true
          _ => false
        }
      _ => false
    }
  } else {
    false
  }
}

///|
fn topic_matches_scope_with(topic : Json, scope : AuthScope, is_device_global : (String) -> Bool) -> Bool {
  let name = topic_name(topic)
  match scope {
    Global => !is_device_global(name)
    Workspace(ws) =>
      if is_device_global(name) {
        false
      } else if is_workspace_aggregate_topic(topic) {
        true
      } else {
        match topic_workspace(topic) {
          Some(w) => w == ws
          None => false
        }
      }
    Vault(ws, v) =>
      if name == "vaultItems" || name == "vaultUses" {
        topic_workspace(topic) == Some(ws) && topic_vault(topic) == Some(v)
      } else if name == "vaults" {
        topic_workspace(topic) == Some(ws)
      } else {
        false
      }
    VaultWorkspace(ws) => name == "vaults" && topic_workspace(topic) == Some(ws)
    VaultAll => name == "vaults" || name == "vaultItems" || name == "vaultUses"
  }
}

///|
/// A value as the core said it, its messages kept as their text and read only once the value is read: what came for
/// a subscription let go of (`ending`) and what is kept of one (Client::keep). Of the messages for one let go of, all
/// but those for one asked from it again or kept are never read, and one of a chat's or a list's is read in 15 to 45
/// ms on a phone: read as they came, they were read in the frames a page or a sheet goes in (2026-11-15).
priv struct Later {
  /// the value before `raw`
  mut base : Json?
  /// the messages' text, in the order they came: a whole value (`{id, value}`) first where `whole`, what changed of it
  /// (`{id, delta}`) after
  raw : Array[String]
  mut whole : Bool
}

///|
/// What it holds as the core has it: its messages read and applied, as Client::take applies them to one let go of.
/// Read once: what it read is its base after. If any queued frame fails to parse or is malformed (e.g. a lone UTF-16
/// surrogate or truncated frame), fail closed (`None`) so a stale `base` is never kept under a newer keep token `v`.
fn Later::now(self : Later) -> Json? {
  let mut v = self.base
  for i, text in self.raw {
    let msg = @json.parse(text) catch {
      _ => {
        self.base = None
        self.raw.clear()
        self.whole = false
        return None
      }
    }
    guard msg is Object(m) else {
      self.base = None
      self.raw.clear()
      self.whole = false
      return None
    }
    match (m.get("value"), m.get("delta"), v) {
      (Some(whole), _, _) if i == 0 && self.whole => v = Some(whole)
      (_, Some(Array(ops)), Some(had)) => v = Some(apply_delta(had, ops))
      _ => {
        self.base = None
        self.raw.clear()
        self.whole = false
        return None
      }
    }
  }
  self.base = v
  self.raw.clear()
  self.whole = false
  v
}

///|
/// Whether it holds a value, as it would with what came for it unread read (Sub::later): what a delta applies to.
fn Sub::holds(self : Sub) -> Bool {
  match self.later {
    Some(l) => l.whole || l.base is Some(_)
    None => self.value is Some(_)
  }
}

///|
/// Its value read as it is, what came for it while let go of and not read yet applied (Sub::later).
fn Sub::catch_up(self : Sub) -> Unit {
  match self.later {
    Some(l) => {
      self.later = None
      self.value = l.now()
    }
    None => ()
  }
}

///|
/// The subscription read: what reads it in a computed follows its changes (Sub.changes).
pub fn Sub::followed(self : Sub) -> Sub {
  if @signals.active_sub() is None {
    self.manual = true
  }
  self.changes.get() |> ignore
  self
}

///|
/// What reads it told it changed: a message for it, or its end (`ended`: -1, no version of its own).
fn Sub::changed(self : Sub, ended? : Bool = false) -> Unit {
  if !ended && self.lists.length() > 0 {
    @signals.start_batch()
    for _, l in self.lists {
      match self.told {
        Some(ops) => l.take_ops(ops, self.value)
        None => l.take_whole(self.value)
      }
    }
    self.changes.set(self.version)
    @signals.end_batch()
    return
  }
  self.changes.set(if ended { -1 } else { self.version })
}

///|
/// The keyed list of its value at field `field` (one the core keys by `key_fields`, its spec's: a chat's `messages` by
/// `seq` and `outgoing`), kept by key as the subscription changes: an item's reader told only as that item changes, the
/// order's only as an item comes, goes or moves (core's keyed.mbt). Its keys are the key's JSON text. Made as it is
/// first asked, from the value it holds then; kept while the subscription is.
pub fn Sub::keyed(self : Sub, field : String, key_fields : Array[String]) -> @signals.KeyedList[String, Json] {
  match self.lists.get(field) {
    Some(l) => l.list
    None => {
      let l : KeyedField = {
        field,
        key_fields: key_fields.map(Json::string),
        // (an item the same object, or structurally equal with physical_equal short-circuiting on shared subtrees)
        list: @signals.keyed_list(same=fn(a, b) { json_same(a, b) }),
      }
      l.take_whole(self.value)
      self.lists[field] = l
      l.list
    }
  }
}

///|
// A retirement watch holds its client; remove it once it is no longer needed.
fn Sub::clear_retirement_watch(self : Sub) -> Unit {
  self.changes.on_unwatched(fn() {  })
}

///|
pub struct Client {
  priv send : (String) -> Unit
  /// a message with bytes beside it (a file's part going up)
  priv send_bytes : (String, Bytes) -> Unit
  priv subs : Map[Int, Sub]
  priv by_key : Map[String, Sub]
  priv calls : Map[Int, (Result[Json, Json]) -> Unit]
  /// what calls that say how they go are told before their answer (`{id, value}`), by the call's id
  priv progress : Map[Int, (Json, Bytes?) -> Unit]
  /// what of a call's values changes nothing a frame reads (Client::quiet), by the call's name; and by the id of each
  /// such call under way
  priv quiet_names : Map[String, (Json) -> Bool]
  priv quiet_calls : Map[Int, (Json) -> Bool]
  /// the calls whose answers nobody reads (Client::unread), by name; and the ids of those under way
  priv unread_names : Map[String, Bool]
  priv unread_calls : Map[Int, Bool]
  /// the calls whose answers change only signals (Client::said), by name; and the ids of those under way
  priv said_names : Map[String, Bool]
  priv said_calls : Map[Int, Bool]
  priv mut next_id : Int
  /// Distinguishes subscriptions when reset reuses an id.
  priv mut epoch : Int
  /// Changes when a new core starts, including a restart that keeps existing subscriptions.
  priv mut generation : Int
  /// the bytes beside the message being taken, if any
  priv mut beside : Bytes?
  /// Changes with every message that changed something (a sub's value or error, a call's answer).
  mut version : Int
  /// The core's reason, once it has failed (`{fatal}`); cleared by `restarted`.
  mut fatal : String?
  /// Set as `fatal` is: what reads it follows it (fatal)
  fatal_said : @signals.Signal[Int]
  /// Who keeps what is awaited of the core (Client::track: mbui's effect.mb outside): a ticket for each call until
  /// its answer, each subscription until its first value (or error)
  priv mut start_wait : (String) -> Int
  priv mut end_wait : (Int) -> Unit
  /// the tickets: by call id, by subscription id
  priv call_waits : Map[Int, Int]
  priv sub_waits : Map[Int, Int]
  /// calls whose effect the core shows on a draft topic (`echo_topic`), by call id: the draft's subscription, whether
  /// the call is answered, whether the draft has changed since it was made; its ticket held until both
  priv echo_waits : Map[Int, (Int, Bool, Bool)]
  /// Told of each subscription made (its id, its topic's name, None) and of its first message (its value, or None
  /// when it could not be read): Client::time_topics
  priv mut timing : ((Int, String, Json?, Bool) -> Unit)?
  /// where the app's attention is, as told last (`client.focus`): told again to a core started anew, which would else
  /// take the app for out of view. The app's own (shown, in front, the workspace) and the chat it shows are told by
  /// separate calls and kept apart: keeping only the last call lost the other, and a chat's call alone left a new core
  /// taking the app for out of view, so nothing it showed was read again (未读消不掉, 2026-11-10)
  priv mut focus : Json?
  /// the chat shown, as told last (`client.focus {chat}`; none once it is left): told again after `focus`
  priv mut focus_chat : Json?
  /// whether the device sends its usage statistics, error reports and traces, as told last (`client.reports`): told
  /// again to a core started anew, which else keeps its traces waiting to be told, and the app's own telling of it
  /// (sfapp's app.mbt) runs again only as the settings change
  priv mut reports : Json?
  /// While the device's performance record is kept (@hostapi.perf_recording): each call's name by its id until it is
  /// answered, so what the core says of it is put to its name (Client::perf_name)
  priv perf_calls : Map[Int, String]
  /// What the ids let go of last were (a subscription ended, a stream cancelled: `topic chats`, `call screen.view`), the
  /// last `gone_kept`: what a message come for one of them after is counted as (Client::unheld)
  priv let_go_of : Map[Int, String]
  /// The messages come for ids nothing held, let be unread (Client::unheld), by what the id was: how many, their
  /// length in all (Client::unheld_said)
  priv unheld_counts : Map[String, (Int, Int)]
  /// Of a topic (its name, its JSON as asked), how many values of its name are kept at most as they are let go of, to
  /// be asked again with their version (Client::keep): 0, none
  priv mut keeps : (String, Json) -> Int
  /// The values kept so, by their subscriptions' lookup key: the value, the version the core said it is (`{id, v}`),
  /// its topic's name, and its topic JSON (for scoped auth/vault invalidation), the oldest first.
  priv kept : Map[String, (Later, String, String, Json)]
  /// What the core is told before a topic is asked (its name, its JSON as asked), each time it is (Client::tells_before)
  priv mut tells : (String, Json) -> Array[(String, Json)]
  /// How many values are kept at most, of every name together (Client::keep's `most`)
  priv mut kept_most : () -> Int
  /// Of the topics kept (by name and params), those whose value kept is shown at once as they are asked again, till
  /// the core answers (Client::show_kept / Client::show_kept_params).
  priv mut shows_kept_params : (String, Json) -> Bool
  /// Unconditional `sensitive` topic predicate: never kept, never shown stale, never `have`/`same`/`from`.
  priv mut sensitive_policy : (String, Json) -> Bool
  /// Device-global / transport-only topic predicate (exempt from `authGen`), generated from `topic-policy.ts`.
  priv mut device_global_policy : (String) -> Bool
  /// Strips sensitive fields from kept values of aggregate topics (`profiles`, `station`, `stationPart`) before storing/showing.
  priv mut kept_sanitizer : (String, Json) -> Json
  /// Authoritative connection instance id from Core (`{ auth: { conn, ... } }`); 0L until synced.
  priv mut conn_id : Int64
  /// Whether a full `{ auth: { scopes, vaults, ... } }` snapshot has been processed for the current `conn_id`.
  /// When an incremental auth boundary arrives before the first full snapshot, baseline `prev == 0` entries in
  /// that first full snapshot are recorded without spuriously invalidating pending protected reads.
  priv mut full_handshake_done : Bool
  /// Previous connection id saved on `restarted()`; restart snapshot must satisfy `conn > min_restart_conn`.
  priv mut min_restart_conn : Int64
  /// Monotonic global/account authorization generation.
  priv mut global_auth_gen : Int
  /// Monotonic aggregate generation for account-level workspace aggregates (`workspaces`, `lockPrompts`, `downloads`).
  priv mut aggregate_auth_gen : Int
  /// Monotonic per-workspace authorization generations.
  priv workspace_auth_gen : Map[String, Int]
  /// Monotonic per-vault (`"ws/vault"`) and per-workspace vault aggregate (`"ws"`) generations.
  priv vault_gen : Map[String, Int]
  /// Monotonic global vault lock generation (bumped on explicit `vault.lock`).
  priv mut vault_global_gen : Int
  /// True after `restarted()` until the new Core delivers its authoritative `{ auth }` snapshot.
  priv mut awaiting_auth_sync : Bool
  /// Scope-level mask watermarks set by `mask_scope` (applies to existing subs, newly created subs, and calls).
  priv mut masked_global_gen : Int
  priv masked_ws_gen : Map[String, Int]
  priv mut masked_ws_agg_gen : Int
  priv masked_vault_gen : Map[String, Int]
  priv mut masked_vault_global_gen : Int
  /// Active undoable mask entries (`id -> (scope, auth_wm, vault_wm, agg_wm)`).
  priv mask_entries : Map[Int, (AuthScope, Int, Int, Int)]
  priv mut next_mask_id : Int
  /// View-id -> `(workspace, owner_call_id)` mapping recorded on `terminal.view` / `screen.view` / `farview.view`.
  priv view_workspaces : Map[String, (String, Int)]
  /// Maps active view-opening stream call ids to their `view` id for cleanup on answer/cancel.
  priv call_view : Map[Int, String]
  /// Authorization context `(conn, name, ws, vault, auth_gen, vault_gen, is_read_or_stream)` recorded for each pending call.
  priv call_auth_ctx : Map[Int, (Int64, String, String, String, Int, Int, Bool)]
  /// Subscribers notified synchronously whenever an auth/vault boundary invalidates a scope.
  priv auth_listeners : Array[(Int, (AuthScope) -> Unit)]
  priv mut next_auth_listener : Int
}

///|
/// A client whose messages go out through `send` (one JSON message each).
/// `send_bytes` sends one with bytes beside it (by default the bytes are dropped: a client that never sends any).
pub fn Client::new(
  send : (String) -> Unit,
  send_bytes? : (String, Bytes) -> Unit = fn(s, _) { send(s) },
) -> Client {
  {
    send,
    send_bytes,
    subs: {},
    by_key: {},
    calls: {},
    progress: {},
    quiet_names: {},
    quiet_calls: {},
    unread_names: {},
    unread_calls: {},
    said_names: {},
    said_calls: {},
    next_id: 1,
    epoch: 0,
    generation: 0,
    beside: None,
    version: 0,
    fatal: None,
    fatal_said: @signals.signal(0),
    start_wait: fn(_) { 0 },
    end_wait: fn(_) {  },
    focus: None,
    focus_chat: None,
    reports: None,
    call_waits: {},
    sub_waits: {},
    echo_waits: {},
    timing: None,
    perf_calls: {},
    let_go_of: {},
    unheld_counts: {},
    keeps: fn(_, _) { 0 },
    kept: {},
    tells: fn(_, _) { [] },
    kept_most: fn() { kept_most },
    shows_kept_params: fn(_, _) { false },
    sensitive_policy: fn(_, _) { false },
    device_global_policy: is_device_global_topic,
    kept_sanitizer: fn(_, v) { v },
    conn_id: 0L,
    full_handshake_done: false,
    min_restart_conn: 0L,
    global_auth_gen: 0,
    aggregate_auth_gen: 1,
    workspace_auth_gen: {},
    vault_gen: {},
    vault_global_gen: 0,
    awaiting_auth_sync: false,
    masked_global_gen: 0,
    masked_ws_gen: {},
    masked_ws_agg_gen: 0,
    masked_vault_gen: {},
    masked_vault_global_gen: 0,
    mask_entries: {},
    next_mask_id: 1,
    view_workspaces: {},
    call_view: {},
    call_auth_ctx: {},
    auth_listeners: [],
    next_auth_listener: 1,
  }
}

///|
/// What the core is told before a topic is asked (`f` of its name and its JSON as asked: calls, each its name and its
/// params, none read the answer of), each time it is asked: as it is first read, asked anew (Client::refresh_topic), and
/// of a core started again (Client::restarted), which knows nothing of what the one before was told. A chat list's
/// window (`chats.window`: how many of its rows go out, no part of its topic) goes so before the list. Said once, as
/// the app starts.
pub fn Client::tells_before(self : Client, f : (String, Json) -> Array[(String, Json)]) -> Unit {
  self.tells = f
}

///|
/// The topics `f` gives a number above 0 (by name and JSON as asked) keep their value as they are let go of: the core
/// is told so (`keep`) and answers with its version, and the topic asked again says it (`have`), the core answering
/// `same`, no value, where it has not changed meanwhile, and what changed from it where it has (`{id, delta, kept}`,
/// applied to the value kept); the value kept is its value then, as it was (nothing parsed, nothing made of it anew).
/// The number is how many values of the topic's name are kept at a time, the oldest of that name forgotten past it
/// (a chat's, the largest the app holds, a few: its count bounded by itself), all of them together `kept_most`. Said
/// once, as the app starts. `most`: how many are kept of every name together (`kept_most` unless said), asked as one is
/// kept.
///
/// The core it speaks to is always of the same build, so it knows `keep` (an unsubscribe answered `{id, v}`, the
/// subscription held till then): a native app's core is packed in it (`core.hbc`), and the web's runs in a worker of
/// the page's own build, which talks only to a core of that build (web/src/core/worker.ts: its channel by the build,
/// an older build's worker retiring and its pages loaded again onto the new one).
pub fn Client::keep(self : Client, f : (String, Json) -> Int, most? : () -> Int = fn() { kept_most }) -> Unit {
  self.keeps = f
  self.kept_most = most
}

///|
/// How many values are kept (Client::keep), of every name together, the oldest forgotten, unless the app says more.
let kept_most : Int = 64

///|
/// The topics `f` says yes to (by name), of those kept (Client::keep), are shown at once as they are asked again: the
/// value kept is the subscription's from the moment it is made (its version -2, below every core's: TopicState's
/// `kept`), the core asked with its version (`have`) and its answer taken as ever (`same`, the value shown going on as
/// the core's, the same object, so nothing worked out of it by identity is made again; what changed from it; the whole
/// value), its first as an answer (`@signals.first_told`). One let go of so lately that the core has not said the
/// version of what it kept (`{id, v}` still on its way) shows that value too, asked whole. None but these: a chat's
/// value kept waits for the core's answer (its page places its rows by its first value), and so do the lists the
/// places open on, shown again at once by the source that read them (sfbase's `last_said`), never to what names a
/// station by them (sfbase's `station_marks`). Said once, as the app starts.
pub fn Client::show_kept(self : Client, f : (String) -> Bool) -> Unit {
  self.shows_kept_params = fn(name, _) { f(name) }
}

///|
/// Parameter-aware version of `Client::show_kept`, used for `byParam` topics such as `stationPart`.
pub fn Client::show_kept_params(self : Client, f : (String, Json) -> Bool) -> Unit {
  self.shows_kept_params = f
}

///|
/// Registers the unconditional `sensitive` topic predicate (from `topic_policy_sensitive`): sensitive topics
/// never retain kept values, never show stale values, and never send `have` or `from`.
pub fn Client::sensitive(self : Client, f : (String, Json) -> Bool) -> Unit {
  self.sensitive_policy = f
}

///|
/// Registers the device-global / transport-only topic predicate (from `topic_policy_device_global`).
pub fn Client::device_global(self : Client, f : (String) -> Bool) -> Unit {
  self.device_global_policy = f
}

///|
/// Registers the kept-value sanitizer (strips sensitive fields from `profiles` / `station` before storing/showing).
pub fn Client::sanitize_kept(self : Client, f : (String, Json) -> Json) -> Unit {
  self.kept_sanitizer = f
}

///|
/// Registers a listener invoked synchronously whenever an auth or vault boundary invalidates a scope.
/// Returns a deregistration closure.
pub fn Client::on_auth_boundary(self : Client, f : (AuthScope) -> Unit) -> () -> Unit {
  let id = self.next_auth_listener
  self.next_auth_listener += 1
  self.auth_listeners.push((id, f))
  fn() {
    match self.auth_listeners.search_by(fn(e) { e.0 == id }) {
      Some(i) => self.auth_listeners.remove(i) |> ignore
      None => ()
    }
  }
}

///|
/// Current authoritative `(conn_id, auth_gen, vault_gen)` for `topic`.
fn Client::current_auth_gen(self : Client, topic : Json) -> Int {
  let name = topic_name(topic)
  if (self.device_global_policy)(name) {
    return 0
  }
  if is_workspace_aggregate_topic(topic) {
    return if self.aggregate_auth_gen > self.global_auth_gen { self.aggregate_auth_gen } else { self.global_auth_gen }
  }
  match topic_workspace(topic) {
    Some(ws) => {
      let w = self.workspace_auth_gen.get(ws).unwrap_or(0)
      if w > self.global_auth_gen { w } else { self.global_auth_gen }
    }
    None => self.global_auth_gen
  }
}

///|
fn Client::current_vault_gen(self : Client, topic : Json) -> Int {
  let name = topic_name(topic)
  if name == "vaultItems" || name == "vaultUses" {
    match (topic_workspace(topic), topic_vault(topic)) {
      (Some(ws), Some(v)) => {
        let g = self.vault_gen.get(ws + "/" + v).unwrap_or(0)
        if g > self.vault_global_gen { g } else { self.vault_global_gen }
      }
      _ => self.vault_global_gen
    }
  } else if name == "vaults" {
    match topic_workspace(topic) {
      Some(ws) => {
        let g = self.vault_gen.get(ws).unwrap_or(0)
        if g > self.vault_global_gen { g } else { self.vault_global_gen }
      }
      None => self.vault_global_gen
    }
  } else {
    0
  }
}

///|
/// Whether the client is awaiting an authoritative `{ auth }` snapshot after `restarted()`.
pub fn Client::awaiting_auth_sync(self : Client) -> Bool {
  self.awaiting_auth_sync
}

///|
/// Returns the current connection instance id (`0L` before auth sync).
pub fn Client::conn_id(self : Client) -> Int64 {
  self.conn_id
}

///|
/// Returns the current authoritative `authGen` for `workspace` (or global `authGen` when `workspace` is empty).
pub fn Client::auth_gen_of(self : Client, workspace? : String = "") -> Int {
  if workspace == "" {
    self.global_auth_gen
  } else {
    let w = self.workspace_auth_gen.get(workspace).unwrap_or(0)
    if w > self.global_auth_gen { w } else { self.global_auth_gen }
  }
}

///|
/// Returns the current authoritative `vaultGen` for `(workspace, vault)`.
pub fn Client::vault_gen_of(self : Client, workspace : String, vault? : String = "") -> Int {
  let key = if vault == "" { workspace } else { workspace + "/" + vault }
  let g = self.vault_gen.get(key).unwrap_or(0)
  if g > self.vault_global_gen { g } else { self.vault_global_gen }
}

///|
/// Recomputes scope-level mask watermarks from active `mask_entries`.
fn Client::recompute_mask_watermarks(self : Client) -> Unit {
  self.masked_global_gen = 0
  self.masked_ws_gen.clear()
  self.masked_ws_agg_gen = 0
  self.masked_vault_gen.clear()
  self.masked_vault_global_gen = 0
  for _, entry in self.mask_entries {
    let (scope, auth_wm, vault_wm, agg_wm) = entry
    match scope {
      Global =>
        if auth_wm > self.masked_global_gen {
          self.masked_global_gen = auth_wm
        }
      Workspace(ws) => {
        if auth_wm > self.masked_ws_gen.get(ws).unwrap_or(0) {
          self.masked_ws_gen[ws] = auth_wm
        }
        if agg_wm > self.masked_ws_agg_gen {
          self.masked_ws_agg_gen = agg_wm
        }
      }
      Vault(ws, v) => {
        let key = ws + "/" + v
        if vault_wm > self.masked_vault_gen.get(key).unwrap_or(0) {
          self.masked_vault_gen[key] = vault_wm
        }
        if vault_wm > self.masked_vault_gen.get(ws).unwrap_or(0) {
          self.masked_vault_gen[ws] = vault_wm
        }
      }
      VaultWorkspace(ws) =>
        if vault_wm > self.masked_vault_gen.get(ws).unwrap_or(0) {
          self.masked_vault_gen[ws] = vault_wm
        }
      VaultAll =>
        if vault_wm > self.masked_vault_global_gen {
          self.masked_vault_global_gen = vault_wm
        }
    }
  }
}

///|
/// Whether `topic` at `(auth_gen, vault_gen)` is currently masked by any active scope mask
/// (Global and Workspace masks cover ALL non-device-global topics, including vault topics).
fn Client::is_topic_masked(self : Client, topic : Json, auth_gen : Int, vault_gen : Int) -> Bool {
  let name = topic_name(topic)
  if (self.device_global_policy)(name) {
    return false
  }
  if self.masked_global_gen > 0 && auth_gen <= self.masked_global_gen {
    return true
  }
  if name == "workspaces" || name == "lockPrompts" || name == "downloads" {
    if self.masked_ws_agg_gen > 0 && auth_gen <= self.masked_ws_agg_gen {
      return true
    }
    for _, wm in self.masked_ws_gen {
      if wm > 0 && auth_gen <= wm {
        return true
      }
    }
  }
  match topic_workspace(topic) {
    Some(ws) => {
      let wm = self.masked_ws_gen.get(ws).unwrap_or(0)
      if wm > 0 && auth_gen <= wm {
        return true
      }
    }
    None => ()
  }
  let is_vault = name == "vaults" || name == "vaultItems" || name == "vaultUses"
  if is_vault {
    if self.masked_vault_global_gen > 0 && vault_gen <= self.masked_vault_global_gen {
      return true
    }
    match (topic_workspace(topic), topic_vault(topic)) {
      (Some(ws), Some(v)) => {
        let k = self.masked_vault_gen.get(ws + "/" + v).unwrap_or(0)
        if k > 0 && vault_gen <= k {
          return true
        }
      }
      (Some(ws), None) => {
        let k = self.masked_vault_gen.get(ws).unwrap_or(0)
        if k > 0 && vault_gen <= k {
          return true
        }
      }
      _ => ()
    }
  }
  false
}

///|
/// Control calls that trigger or manage auth/vault transitions themselves and must never be self-blocked by masks.
fn is_control_call(name : String) -> Bool {
  name.has_prefix("client.") ||
  name == "auth.signOut" ||
  name == "auth.deleteAccount" ||
  name == "vault.lock"
}

///|
/// Protected sensitive-return read/setup calls whose late `ok` replies must be invalidated when their
/// scope's generation advances (`vault.setup` returns recovery words). Committed ordinary writes and
/// non-vaultGen reads (`vault.state`/`vault.prompts`) are NOT in this set.
fn is_protected_read_call(name : String) -> Bool {
  name == "vault.open" ||
  name == "vault.openItem" ||
  name == "vault.export" ||
  name == "vault.setup"
}

///|
/// Whether an outgoing call is blocked by an active scope mask.
fn Client::is_call_masked(self : Client, name : String, ws : String, vault : String, auth_gen : Int, vault_gen : Int) -> Bool {
  if is_control_call(name) {
    return false
  }
  if self.masked_global_gen > 0 && auth_gen <= self.masked_global_gen {
    return true
  }
  if ws != "" {
    let wm = self.masked_ws_gen.get(ws).unwrap_or(0)
    if wm > 0 && auth_gen <= wm {
      return true
    }
  }
  if name.has_prefix("vault.") {
    if self.masked_vault_global_gen > 0 && vault_gen <= self.masked_vault_global_gen {
      return true
    }
    if ws != "" {
      let key = if vault == "" { ws } else { ws + "/" + vault }
      let vm = self.masked_vault_gen.get(key).unwrap_or(0)
      if vm > 0 && vault_gen <= vm {
        return true
      }
    }
  }
  false
}

///|
/// Synchronously masks and invalidates all active subs, in-flight `o.keeping`, `self.kept`, and
/// registered listeners for `scope` (used on local account switch / `vault.lock` before next paint/input).
/// Active subs and newly created subs remain masked against packets from the masked generation until
/// a newer generation arrives, a Core `{ auth }` boundary advances, or the returned undo handle is called
/// (e.g. when `auth.deleteAccount` or `auth.signOut` fails offline).
pub fn Client::mask_scope(self : Client, scope : AuthScope) -> () -> Unit {
  let mask_id = self.next_mask_id
  self.next_mask_id += 1
  let (auth_wm, vault_wm) = match scope {
    Global => {
      let mut m = if self.global_auth_gen > 0 { self.global_auth_gen } else { 1 }
      if self.aggregate_auth_gen > m { m = self.aggregate_auth_gen }
      for _, g in self.workspace_auth_gen {
        if g > m { m = g }
      }
      (m, 0)
    }
    Workspace(ws) => {
      let g = self.auth_gen_of(workspace=ws)
      (if g > 0 { g } else { 1 }, 0)
    }
    Vault(ws, v) => {
      let g = self.vault_gen_of(ws, vault=v)
      (0, if g > 0 { g } else { 1 })
    }
    VaultWorkspace(ws) => {
      let g = self.vault_gen_of(ws)
      (0, if g > 0 { g } else { 1 })
    }
    VaultAll => {
      let mut m = if self.vault_global_gen > 0 { self.vault_global_gen } else { 1 }
      for _, g in self.vault_gen {
        if g > m { m = g }
      }
      (0, m)
    }
  }
  let agg_wm = match scope {
    Workspace(_) => if self.aggregate_auth_gen > self.global_auth_gen { self.aggregate_auth_gen } else { self.global_auth_gen }
    _ => 0
  }
  self.mask_entries[mask_id] = (scope, auth_wm, vault_wm, agg_wm)
  self.recompute_mask_watermarks()
  self.invalidate_scope_inner(scope, true)
  fn() {
    if !self.mask_entries.contains(mask_id) {
      return
    }
    self.mask_entries.remove(mask_id)
    self.recompute_mask_watermarks()
    let subs = self.subs.values().filter(fn(s) { !s.ending }).to_array()
    subs.sort_by_key(fn(s) { s.id })
    for s in subs {
      if !topic_matches_scope_with(s.topic, scope, self.device_global_policy) {
        continue
      }
      let cur_a = self.current_auth_gen(s.topic)
      let cur_v = self.current_vault_gen(s.topic)
      if !self.is_topic_masked(s.topic, cur_a, cur_v) {
        s.masked = false
        s.masked_auth_gen = 0
        s.masked_vault_gen = 0
        self.ask(s)
      }
    }
  }
}

///|
fn Client::invalidate_scope(self : Client, scope : AuthScope) -> Unit {
  self.invalidate_scope_inner(scope, false)
}

///|
/// Localized `auth_stale` message provider injected by the app host (`@sf.t("core-misc.auth.stale")`).
/// Defaults to neutral English so `core` has no dependency on `sf`.
// kept across runs: installed once by the app host as it starts
pub let auth_stale_message : Ref[() -> String] = Ref(fn() {
  "Authorization or lock state changed; please retry"
})

///|
fn auth_stale_json() -> Json {
  {
    "code": Json::string("auth_stale"),
    "message": Json::string((auth_stale_message.val)()),
  }
}

///|
fn call_matches_scope(name : String, ws : String, vault : String, scope : AuthScope) -> Bool {
  if name.has_prefix("client.") {
    return false
  }
  match scope {
    Global => true
    Workspace(w) => ws != "" && ws == w
    Vault(w, v) =>
      name.has_prefix("vault.") && ws == w && (vault == "" || vault == v)
    VaultWorkspace(w) => name.has_prefix("vault.") && ws == w
    VaultAll => name.has_prefix("vault.")
  }
}

///|
fn Client::invalidate_scope_inner(self : Client, scope : AuthScope, mask : Bool) -> Unit {
  let kept_drop : Array[String] = []
  for k, entry in self.kept {
    if topic_matches_scope_with(entry.3, scope, self.device_global_policy) {
      kept_drop.push(k)
    }
  }
  for k in kept_drop {
    self.kept.remove(k)
  }
  // Invalidate ONLY pending protected plaintext read calls and streams whose scope is affected
  // (e.g. `vault.open` after lock). NEVER fail committed write calls (`vault.lock`, `auth.signOut`,
  // `auth.deleteAccount`, `chat.send`) on boundary — Core validates writes before execution.
  let stale_calls : Array[Int] = []
  for id, ctx in self.call_auth_ctx {
    if ctx.6 && call_matches_scope(ctx.1, ctx.2, ctx.3, scope) {
      stale_calls.push(id)
    }
  }
  @signals.start_batch()
  for id in stale_calls {
    let was_stream = self.progress.contains(id)
    self.call_auth_ctx.remove(id)
    if was_stream {
      (self.send)(Json::object({ "id": Json::number(id.to_double()), "cancel": Json::boolean(true) }).stringify())
    }
    self.answer(id, Err(auth_stale_json()))
  }
  let subs = self.subs.values().to_array()
  for s in subs {
    if !topic_matches_scope_with(s.topic, scope, self.device_global_policy) {
      continue
    }
    if s.ending {
      // Seal in-flight `o.keeping` / `ending` subscriptions so late messages can never write back.
      s.keeping = false
      s.gen_expired = true
      s.value = None
      s.held = None
      s.later = None
      self.subs.remove(s.id)
      self.let_go(s.id, "topic " + topic_name(s.topic))
    } else {
      let preserved = match scope {
        Workspace(ws) if !mask && topic_name(s.topic) == "workspaces" =>
          prune_workspace_from_workspaces_json(s.value, ws)
        _ => None
      }
      s.value = preserved
      s.held = None
      s.error = None
      s.later = None
      s.told = None
      s.from = None
      s.waiting = false
      s.version = 0
      s.sub_conn = self.conn_id
      s.sub_auth_gen = self.current_auth_gen(s.topic)
      s.sub_vault_gen = self.current_vault_gen(s.topic)
      if mask {
        s.masked = true
        s.masked_auth_gen = s.sub_auth_gen
        s.masked_vault_gen = s.sub_vault_gen
      } else {
        s.masked = false
        s.masked_auth_gen = 0
        s.masked_vault_gen = 0
      }
      s.changed()
    }
  }
  for listener in self.auth_listeners.copy() {
    (listener.1)(scope)
  }
  @signals.end_batch()
}

///|
/// What the app times of its topics (still.fail's Android app's bar_switch): `f(id, topic,
/// None, false)` as a subscription is made and asked of the core, `f(id, topic, value, true)` as its first message is
/// taken (its value; None: an error). Nothing here reads a clock: the times are the caller's.
pub fn Client::time_topics(self : Client, f : ((Int, String, Json?, Bool) -> Unit)?) -> Unit {
  self.timing = f
}

///|
/// What is asked of the core is awaited until it is answered (a call) or first read (a subscription): `start` is told
/// what it is and gives a ticket, `end` is given the ticket back (mbui's `@ui.runtime().outside_start` and
/// `outside_end`, so a screen is not settled while it waits on the core).
pub fn Client::track(self : Client, start : (String) -> Int, end : (Int) -> Unit) -> Unit {
  self.start_wait = start
  self.end_wait = end
}

///|
fn Client::end_call_wait(self : Client, id : Int) -> Unit {
  match self.call_waits.get(id) {
    Some(t) => {
      self.call_waits.remove(id)
      (self.end_wait)(t)
    }
    None => ()
  }
}

///|
fn Client::end_sub_wait(self : Client, id : Int) -> Unit {
  match self.sub_waits.get(id) {
    Some(t) => {
      self.sub_waits.remove(id)
      (self.end_wait)(t)
    }
    None => ()
  }
}

///|
fn topic_json(topic : String, params : Map[String, Json]) -> Json {
  let m : Map[String, Json] = { "topic": Json::string(topic) }
  for k, v in params {
    m[k] = v
  }
  Json::object(m)
}

///|
/// Find an existing subscription without constructing and escaping its whole JSON object on every read. Each part is
/// tagged and length-prefixed. `topic_json` lets a parameter named `topic` replace the supplied name, so do that here
/// too and keep the remaining parameters in the same order as the object sent to the core.
fn subscribe_key(topic : String, params : Map[String, Json]) -> String {
  let b = StringBuilder()
  let part = fn(kind : Char, x : String) {
    b.write_char(kind)
    b.write_string(x.length().to_string())
    b.write_char(':')
    b.write_string(x)
  }
  match params.get("topic") {
    Some(String(x)) => part('s', x)
    Some(v) => part('j', v.stringify())
    None => part('s', topic)
  }
  for k, v in params {
    if k != "topic" {
      part('k', k)
      match v {
        String(x) => part('s', x)
        _ => part('j', v.stringify())
      }
    }
  }
  b.to_string()
}

///|
/// A topic's name (its `topic`), without its params.
fn topic_name(t : Json) -> String {
  match t {
    Object(m) =>
      match m.get("topic") {
        Some(String(n)) => n
        _ => ""
      }
    _ => ""
  }
}

///|
/// An edit of a draft the core keeps (a form's), by call, and the topic that draft is read from: the call is answered
/// at once, the draft as the station has it comes after. What is asked is awaited until the draft has come too (a
/// scripted run's `answered NAME`, a screen settled), so what depends on the draft (a button it lets be pressed) is
/// there when the step after looks.
fn echo_topic(name : String) -> String? {
  match name {
    "agentEnv.form.edit" => Some("agentEnvForm")
    "profile.flow.edit" => Some("profileFlow")
    _ => None
  }
}

///|
/// The subscription to the draft an edit `name` with `params` changes (`echo_topic`: its topic, the same station and
/// form), if the client has one.
fn Client::echo_of(self : Client, name : String, params : Json) -> Sub? {
  guard echo_topic(name) is Some(topic) else { return None }
  guard params is Object(p) else { return None }
  for _, s in self.subs {
    guard s.topic is Object(t) else { continue }
    if topic_name(s.topic) == topic && t.get("station") == p.get("station") && t.get("form") == p.get("form") {
      return Some(s)
    }
  }
  None
}

///|
/// The subscription to `topic` with `params`: made (and asked of the core) the first time, the same one after that,
/// so a view can call this every frame. Repeated calls share one direct hold, not independently releasable handles;
/// `unsubscribe` releases that direct hold, while any graph or legacy readers continue to hold the topic.
pub fn Client::subscribe(
  self : Client,
  topic : String,
  params? : Map[String, Json] = {},
) -> Sub {
  self.subscribe_as(topic, params, true)
}

///|
/// Read a topic through the signal graph or a legacy source; unlike `subscribe`, this does not hold a raw Sub.
pub fn Client::follow_topic(self : Client, topic : String, params? : Map[String, Json] = {}) -> Sub {
  self.subscribe_as(topic, params, false).followed()
}

///|
fn Client::subscribe_as(self : Client, topic : String, params : Map[String, Json], direct : Bool) -> Sub {
  let look = subscribe_key(topic, params)
  match self.by_key.get(look) {
    Some(s) => {
      if direct { s.direct = true }
      s
    }
    None => {
      let t = topic_json(topic, params)
      let key = t.stringify()
      let id = self.next_id
      self.next_id += 1
      let from = self.from_of(t)
      let cur_a = self.current_auth_gen(t)
      let cur_v = self.current_vault_gen(t)
      let is_masked = self.is_topic_masked(t, cur_a, cur_v)
      let s = {
        id,
        topic: t,
        value: None,
        error: None,
        version: 0,
        waiting: false,
        key,
        look,
        changes: @signals.signal(0),
        manual: false,
        direct,
        retiring: false,
        value_generation: self.generation,
        from,
        ending: false,
        keeping: false,
        held: None,
        lists: {},
        told: None,
        later: None,
        sub_conn: self.conn_id,
        sub_auth_gen: cur_a,
        sub_vault_gen: cur_v,
        gen_expired: false,
        masked: is_masked,
        masked_auth_gen: if is_masked { cur_a } else { 0 },
        masked_vault_gen: if is_masked { cur_v } else { 0 },
      }
      self.subs[id] = s
      self.by_key[look] = s
      self.show_kept_of(s)
      self.ask(s)
      match self.timing {
        Some(f) => f(id, topic, None, false)
        None => ()
      }
      s
    }
  }
}

///|
/// A subscription just made shown at once as what is kept of it (Client::show_kept): the value kept, else one of its
/// let go of whose version the core has not said yet; nothing where neither is, or its topic is not shown so.
fn Client::show_kept_of(self : Client, s : Sub) -> Unit {
  let name = topic_name(s.topic)
  guard s.from is None && !(self.sensitive_policy)(name, s.topic) && (self.shows_kept_params)(name, s.topic) else { return }
  let cur_auth = self.current_auth_gen(s.topic)
  let cur_vault = self.current_vault_gen(s.topic)
  let shown = match self.kept_of(s.look) {
    Some((value, _, _)) => {
      let clean = (self.kept_sanitizer)(name, value)
      s.held = Some(clean)
      Some(clean)
    }
    None => {
      let mut last : Sub? = None
      for _, o in self.subs {
        if o.keeping && !o.gen_expired && o.look == s.look && o.holds() &&
          o.sub_conn == self.conn_id && o.sub_auth_gen == cur_auth && o.sub_vault_gen == cur_vault &&
          last.map_or(true, fn(l) { l.id < o.id }) {
          last = Some(o)
        }
      }
      last.bind(fn(o) {
        o.catch_up()
        o.value.map(fn(v) { (self.kept_sanitizer)(name, v) })
      })
    }
  }
  match shown {
    Some(v) => {
      s.value = Some(v)
      s.version = -2
    }
    None => ()
  }
}

///|
/// Of topic `t` with a `limit` (the first rows of a list, more of them asked now), a subscription to it that has a
/// value with other params alike but its limit: what its first value comes as what changed from.
fn Client::from_of(self : Client, t : Json) -> Int? {
  guard !(self.sensitive_policy)(topic_name(t), t) else { return None }
  guard t is Object(want) && want.get("limit") is Some(_) else { return None }
  let cur_auth = self.current_auth_gen(t)
  let cur_vault = self.current_vault_gen(t)
  let mut best : Sub? = None
  for _, s in self.subs {
    guard !s.ending && !s.gen_expired && s.sub_conn == self.conn_id && s.sub_auth_gen == cur_auth && s.sub_vault_gen == cur_vault && s.value is Some(_) && s.topic is Object(has) && has.length() == want.length() else { continue }
    let alike = want.iter().all(fn(kv) { kv.0 == "limit" || has.get(kv.0) == Some(kv.1) })
    if alike && has.get("limit") is Some(_) && (best is None || best.map_or(0, fn(b) { b.id }) < s.id) {
      best = Some(s)
    }
  }
  best.map(fn(s) { s.id })
}

///|
fn Client::watch_retirement(self : Client, s : Sub) -> Unit {
  let epoch = self.epoch
  let id = s.id
  s.changes.on_unwatched(fn() {
    @signals.after_flush(fn() {
      if self.epoch == epoch {
        match self.subs.get(id) {
          Some(current) => {
            current.clear_retirement_watch()
            self.retire_if_unused(current)
          }
          None => ()
        }
      }
    })
  })
}

///|
/// Look up an existing subscription without acquiring it.
pub fn Client::peek_topic(self : Client, topic : String, params? : Map[String, Json] = {}) -> Sub? {
  self.by_key.get(subscribe_key(topic, params))
}

///|
/// The core generation and whether this topic's retained value came from it. This lookup acquires no subscription.
pub fn Client::topic_generation(self : Client, topic : String, params? : Map[String, Json] = {}) -> (Int, Bool) {
  let fresh = match self.peek_topic(topic, params~) {
    Some(s) => s.value_generation == self.generation
    None => true
  }
  (self.generation, fresh)
}

///|
fn Client::ask(self : Client, s : Sub) -> Unit {
  for told in (self.tells)(topic_name(s.topic), s.topic) {
    self.call(told.0, params=told.1) |> ignore
  }
  self.end_sub_wait(s.id)
  self.sub_waits[s.id] = (self.start_wait)("core: \{s.key}")
  perf_out("sub " + topic_name(s.topic))
  // keyed: lists the core keys (threads, chats…) change item by item rather than as whole lists (delta.mbt applies both)
  let m : Map[String, Json] = {
    "id": Json::number(s.id.to_double()),
    "subscribe": s.topic,
    "keyed": Json::boolean(true),
  }
  match s.from {
    Some(f) => m["from"] = Json::number(f.to_double())
    None => ()
  }
  // (its value kept as it was let go of: the version of it, for the core to answer `same` where it is that still)
  if !(self.sensitive_policy)(topic_name(s.topic), s.topic) {
    match self.kept.get(s.look) {
      Some((_, v, _, _)) => m["have"] = Json::string(v)
      None => ()
    }
  }
  if self.conn_id > 0L {
    m["conn"] = Json::number(self.conn_id.to_double())
    m["authGen"] = Json::number(self.current_auth_gen(s.topic).to_double())
    let name = topic_name(s.topic)
    if name == "vaults" || name == "vaultItems" || name == "vaultUses" {
      m["vaultGen"] = Json::number(self.current_vault_gen(s.topic).to_double())
    }
  }
  (self.send)(Json::object(m).stringify())
}

///|
/// Ask for a fresh value while keeping the same Sub and its readers. A new wire id discards replies to the old ask.
pub fn Client::refresh_topic(self : Client, topic : String, params? : Map[String, Json] = {}) -> Unit {
  match self.by_key.get(subscribe_key(topic, params)) {
    Some(s) => {
      let old_id = s.id
      self.end_sub_wait(old_id)
      s.clear_retirement_watch()
      self.subs.remove(old_id)
      self.let_go(old_id, "topic " + topic_name(s.topic))
      let id = self.next_id
      self.next_id += 1
      s.id = id
      self.subs[id] = s
      let pending = self.echo_waits.to_array()
      for p in pending {
        let (call, (sub, answered, seen)) = p
        if sub == old_id { self.echo_waits[call] = (id, answered, seen) }
      }
      (self.send)(({ "id": Json::number(old_id.to_double()), "unsubscribe": true } : Json).stringify())
      if s.error is Some(_) {
        s.error = None
        s.changes.set(s.changes.untracked() + 1)
      }
      self.ask(s)
      self.retire_if_unused(s)
    }
    None => ()
  }
}

///|
/// Release a direct subscriber. Other graph or legacy readers keep the subscription until they leave too.
pub fn Client::unsubscribe(self : Client, s : Sub) -> Unit {
  if self.subs.get(s.id) is Some(current) && physical_equal(current, s) {
    s.direct = false
    s.retiring = true
    self.retire_if_unused(s)
  }
}

///|
/// `s`'s first value come: the one it was asked from let go of, if it is waiting for that.
fn Client::came_from(self : Client, s : Sub) -> Unit {
  guard s.from is Some(f) else { return }
  s.from = None
  match self.subs.get(f) {
    Some(o) if o.ending && !self.subs.values().any(fn(x) { x.from == Some(f) }) => {
      self.subs.remove(f)
      self.let_go(f, "topic " + topic_name(o.topic))
      (self.send)(({ "id": Json::number(f.to_double()), "unsubscribe": true } : Json).stringify())
    }
    _ => ()
  }
}

///|
/// End a subscription once no reader holds it.
fn Client::end_subscription(self : Client, s : Sub) -> Unit {
  if self.subs.get(s.id) is Some(current) && physical_equal(current, s) {
    self.end_sub_wait(s.id)
    s.clear_retirement_watch()
    self.by_key.remove(s.look)
    s.changed(ended=true)
    // (one asked from it still waiting for its first value, which comes as what changed from this one's: kept till
    // then, Client::came_from)
    if self.subs.values().any(fn(o) { o.from == Some(s.id) }) {
      s.ending = true
      return
    }
    let m : Map[String, Json] = {
      "id": Json::number(s.id.to_double()),
      "unsubscribe": Json::boolean(true),
    }
    // (its value kept: let go of once the core says what it is, Client::take. Said so whether its first value has come
    // yet or not: what the app sends is what it means to do with it, never which came first, the core's answer or its
    // leaving (a replay, a slow core). What comes before the core's word of it is applied to it as ever; none come, none
    // kept, and it is asked again as ever)
    let name = topic_name(s.topic)
    if s.error is None && !s.gen_expired && !(self.sensitive_policy)(name, s.topic) && (self.keeps)(name, s.topic) > 0 {
      s.ending = true
      s.keeping = true
      m["keep"] = Json::boolean(true)
      (self.send)(Json::object(m).stringify())
      return
    }
    self.subs.remove(s.id)
    self.let_go(s.id, "topic " + topic_name(s.topic))
    (self.send)(Json::object(m).stringify())
  }
}

///|
/// Ends a topic if it was asked, without asking the core for a topic the page never read.
pub fn Client::unsubscribe_topic(
  self : Client,
  topic : String,
  params? : Map[String, Json] = {},
) -> Unit {
  match self.by_key.get(subscribe_key(topic, params)) {
    Some(s) => {
      s.manual = false
      s.direct = false
      s.retiring = true
      self.retire_if_unused(s)
    }
    None => ()
  }
}

///|
/// A legacy Source reader left; a direct Sub holder and other graph readers retain their interests.
pub fn Client::leave_topic(self : Client, topic : String, params? : Map[String, Json] = {}) -> Unit {
  match self.by_key.get(subscribe_key(topic, params)) {
    Some(s) => {
      s.manual = false
      s.retiring = true
      self.retire_if_unused(s)
    }
    None => ()
  }
}

///|
/// A graph-owned reader went away. Preserve any legacy untracked hold, and any other graph reader of this Sub.
pub fn Client::release_topic(
  self : Client,
  topic : String,
  params? : Map[String, Json] = {},
) -> Unit {
  match self.by_key.get(subscribe_key(topic, params)) {
    Some(s) => {
      s.retiring = true
      self.retire_if_unused(s)
    }
    None => ()
  }
}

///|
fn Client::retire_if_unused(self : Client, s : Sub) -> Unit {
  if self.subs.get(s.id) is Some(current) && physical_equal(current, s) &&
    s.retiring && !s.manual && !s.direct {
    if s.changes.watched() {
      // Only a pending retirement needs this callback. Installing it on every Sub would retain the Client in a cycle.
      self.watch_retirement(s)
    } else {
      self.end_subscription(s)
    }
  }
}

///|
/// Extracts `(workspace, vault, account)` target hints from call `params` for `auth` binding.
fn call_params_target(params : Json) -> (String, String, String) {
  let ws = match params {
    Object(p) =>
      match p.get("workspace") {
        Some(String(w)) if w.length() > 0 => w
        _ =>
          match p.get("scope") {
            Some(String(s)) if s.length() > 0 => s
            _ =>
              match p.get("station") {
                Some(String(st)) if st.length() > 0 =>
                  match st.find("/") {
                    Some(i) => st[:i].to_owned()
                    None => st
                  }
                _ =>
                  match p.get("key") {
                    Some(String(k)) if k.has_prefix("new:") && k.length() > 4 => k[4:].to_owned()
                    Some(String(k)) if k.contains("/") =>
                      match k.find("/") {
                        Some(i) => k[:i].to_owned()
                        None => ""
                      }
                    _ => ""
                  }
              }
          }
      }
    _ => ""
  }
  let vault = match params {
    Object(p) =>
      match p.get("vault") {
        Some(String(v)) if v.length() > 0 => v
        _ => ""
      }
    _ => ""
  }
  let account = match params {
    Object(p) =>
      match p.get("account") {
        Some(String(a)) if a.length() > 0 => a
        _ => ""
      }
    _ => ""
  }
  (ws, vault, account)
}

///|
/// Attaches `{ conn, workspace?, account?, vault?, authGen, vaultGen? }` to every non-`client.*` RPC
/// on a handshaked connection (`conn_id > 0`), eliminating any hardcoded write-RPC allowlist drift.
fn Client::build_call_auth(self : Client, name : String, params : Json) -> (Json?, String, String, Int, Int) {
  if self.conn_id <= 0L || name.has_prefix("client.") {
    return (None, "", "", 0, 0)
  }
  let (raw_ws, vault, account) = call_params_target(params)
  let ws = if raw_ws != "" {
    raw_ws
  } else {
    match params {
      Object(o) =>
        match o.get("view") {
          Some(String(v)) =>
            match self.view_workspaces.get(v) {
              Some((w, _)) => w
              None => ""
            }
          _ => ""
        }
      _ => ""
    }
  }
  let auth_gen = self.auth_gen_of(workspace=ws)
  let vault_gen = if name.has_prefix("vault.") && name != "vault.lock" {
    self.vault_gen_of(ws, vault~)
  } else {
    0
  }
  let auth : Map[String, Json] = {
    "conn": Json::number(self.conn_id.to_double()),
    "authGen": Json::number(auth_gen.to_double()),
  }
  if ws != "" {
    auth["workspace"] = Json::string(ws)
  }
  if account != "" {
    auth["account"] = Json::string(account)
  }
  if vault != "" {
    auth["vault"] = Json::string(vault)
  }
  if name.has_prefix("vault.") && name != "vault.lock" {
    auth["vaultGen"] = Json::number(vault_gen.to_double())
  }
  (Some(Json::object(auth)), ws, vault, auth_gen, vault_gen)
}

///|
/// Calls `name` with `params`; `on_done` gets its answer (`ok`) or the core's error (`{code, message, status?}`).
/// Returns the call's id. A value the call sends before its answer (how far it has got) is passed on only to a
/// `stream`'s `on_value`.
/// `bytes` go beside the call (a file's part: `station.upload.part`).
/// No `on_done`: nobody reads its answer (a call told and let go: `client.focus`, `prefs.set`). It goes as any call,
/// its id its own; its answer, taken as it comes, runs nothing, builds nothing and is awaited by nothing (Client::
/// call_said), as one said unread by its name (Client::unread). One that reads it says so with an `on_done` that does
/// something: an empty one is no reader (detlint's `empty-on-done`).
pub fn Client::call(
  self : Client,
  name : String,
  params? : Json = Json::object({}),
  bytes? : Bytes? = None,
  on_done? : (Result[Json, Json]) -> Unit,
) -> Int {
  if name == "client.reports" {
    self.reports = Some(params)
  }
  if name == "client.focus" {
    match params {
      Object(o) if o.contains("chat") => self.focus_chat = Some(params)
      // (left: only the chat it names, as the core lets go only of that one; another may have been told since)
      Object(o) if o.contains("left") =>
        match (self.focus_chat, o.get("left")) {
          (Some(Object(was)), Some(Object(left))) =>
            match was.get("chat") {
              Some(Object(c)) if c.get("station") == left.get("station") &&
                c.get("session") == left.get("session") => self.focus_chat = None
              _ => ()
            }
          _ => ()
        }
      _ => self.focus = Some(params)
    }
  }
  let id = self.next_id
  self.next_id += 1
  match on_done {
    Some(f) => self.calls[id] = f
    None => ()
  }
  // (its name, for what its answer is in the record and in a hang: Client::perf_name)
  self.perf_calls[id] = name
  if perf_counts() {
    perf_out(name)
  }
  // (one whose answer nobody reads is awaited by nothing: its answer, taken as it comes, asks for no frame)
  if on_done is None || self.unread_names.contains(name) {
    self.unread_calls[id] = true
  } else {
    self.call_waits[id] = (self.start_wait)("core: \{name} (call \{id})")
  }
  // (one whose answer changes only signals: taken as it comes, what read them built again, nothing else)
  if self.said_names.contains(name) {
    self.said_calls[id] = true
  }
  match self.echo_of(name, params) {
    Some(e) => self.echo_waits[id] = (e.id, false, false)
    None => ()
  }
  let m : Map[String, Json] = {
    "id": Json::number(id.to_double()),
    "call": Json::string(name),
    "params": params,
  }
  let (call_auth, call_ws, call_vault, call_auth_gen, call_vault_gen) = self.build_call_auth(name, params)
  let (raw_ws, eff_vault, _) = call_params_target(params)
  let eff_ws = if raw_ws != "" {
    raw_ws
  } else {
    match params {
      Object(o) =>
        match o.get("view") {
          Some(String(v)) =>
            match self.view_workspaces.get(v) {
              Some((w, _)) => w
              None => ""
            }
          _ => ""
        }
      _ => ""
    }
  }
  let eff_auth_gen = if call_auth is Some(_) && eff_ws != "" { call_auth_gen } else { self.auth_gen_of(workspace=eff_ws) }
  let eff_vault_gen = if call_auth is Some(_) { call_vault_gen } else if name.has_prefix("vault.") { self.vault_gen_of(eff_ws, vault=eff_vault) } else { 0 }
  if self.is_call_masked(name, eff_ws, eff_vault, eff_auth_gen, eff_vault_gen) {
    self.answer(id, Err(auth_stale_json()))
    return id
  }
  if name == "terminal.view" || name == "screen.view" || name == "farview.view" {
    match params {
      Object(o) =>
        match (o.get("view"), eff_ws) {
          (Some(String(v)), ws) if v != "" && ws != "" => {
            self.view_workspaces[v] = (ws, id)
            self.call_view[id] = v
          }
          _ => ()
        }
      _ => ()
    }
  }
  let is_read_or_stream = is_protected_read_call(name) || self.progress.contains(id)
  match call_auth {
    Some(auth) => {
      m["auth"] = auth
      if on_done is Some(_) || is_read_or_stream {
        self.call_auth_ctx[id] = (self.conn_id, name, if call_ws != "" { call_ws } else { eff_ws }, call_vault, eff_auth_gen, call_vault_gen, is_read_or_stream)
      }
    }
    None => ()
  }
  match bytes {
    Some(b) => (self.send_bytes)(Json::object(m).stringify(), b)
    None => (self.send)(Json::object(m).stringify())
  }
  id
}

///|
/// Calls `name` like `call`, for a call whose answer comes with bytes beside
/// it (a picture, a file's contents): `on_done` gets them with the answer.
pub fn Client::call_bytes(
  self : Client,
  name : String,
  params? : Json = Json::object({}),
  on_done~ : (Result[(Json, Bytes?), Json]) -> Unit,
) -> Int {
  self.call(name, params~, on_done=fn(r) {
    match r {
      Ok(j) => on_done(Ok((j, self.beside)))
      Err(e) => on_done(Err(e))
    }
  })
}

///|
/// Calls `name` like `call`, for a call that says how it goes before its answer (`station.preview` with `stream`: an
/// answer's head, then each piece of its body with the bytes beside it): `on_value` gets each such value and the bytes
/// beside it, then `on_done` the answer. Returns the call's id (`cancel` stops it).
pub fn Client::stream(
  self : Client,
  name : String,
  params? : Json = Json::object({}),
  bytes? : Bytes? = None,
  on_value~ : (Json, Bytes?) -> Unit,
  on_done? : (Result[Json, Json]) -> Unit,
) -> Int {
  let id = self.next_id
  self.progress[id] = on_value
  match self.quiet_names.get(name) {
    Some(f) => self.quiet_calls[id] = f
    None => ()
  }
  // (its values are read as they come: awaited till its answer, whether that is read or not)
  self.call(name, params~, bytes~, on_done=fn(r) {
    self.progress.remove(id)
    self.quiet_calls.remove(id)
    match on_done {
      Some(f) => f(r)
      None => ()
    }
  })
}

///|
/// Calls `name` like `stream`, for a call whose answer comes with bytes beside it (`station.file` with `progress`: how
/// much of the file has come, then the file): `on_done` gets them with the answer.
pub fn Client::stream_bytes(
  self : Client,
  name : String,
  params? : Json = Json::object({}),
  on_value~ : (Json, Bytes?) -> Unit,
  on_done~ : (Result[(Json, Bytes?), Json]) -> Unit,
) -> Int {
  self.stream(name, params~, on_value~, on_done=fn(r) {
    match r {
      Ok(j) => on_done(Ok((j, self.beside)))
      Err(e) => on_done(Err(e))
    }
  })
}

///|
/// A call that says how it goes (`stream`) stopped in the core: nothing more of it comes, its answer included.
pub fn Client::cancel(self : Client, id : Int) -> Unit {
  if self.progress.contains(id) {
    self.progress.remove(id)
    self.quiet_calls.remove(id)
    self.calls.remove(id)
    self.call_auth_ctx.remove(id)
    match self.call_view.get(id) {
      Some(v) => {
        self.call_view.remove(id)
        match self.view_workspaces.get(v) {
          Some((_, owner_id)) if owner_id == id => self.view_workspaces.remove(v)
          _ => ()
        }
      }
      None => ()
    }
    self.let_go(id, "call " + self.perf_calls.get(id).unwrap_or("?"))
    self.perf_calls.remove(id)
    self.end_call_wait(id)
    let m : Map[String, Json] = { "id": Json::number(id.to_double()), "cancel": Json::boolean(true) }
    (self.send)(Json::object(m).stringify())
  }
}

///|
/// Whether message `m` is a topic's change alone, its value or what changed of it (its first too: the runtime's wait
/// for it ended as it is taken, Runtime::outside_end being only that; no edit's draft come with it): what it changes is
/// said by its topic's signal and nothing else (Sub::changed), so it may be taken as it comes, before the frame decides
/// what it does (@ui.on_message_said). (A chat opened was built twice for its first values, taken by the frame: the
/// frame it was opened in again, or the next whole, 2026-10-30.)
pub fn Client::topic_said(self : Client, m : Map[String, Json]) -> Bool {
  if m.contains("fatal") || m.contains("auth") {
    return false
  }
  let id = match m.get("id") {
    Some(Number(d, ..)) => d.to_int()
    _ => return false
  }
  match self.subs.get(id) {
    Some(s) =>
      !self.echo_waits.values().any(fn(w) { w.0 == id }) &&
      (
        m.contains("value") ||
        m.contains("delta") ||
        m.contains("error") ||
        m.contains("waiting") ||
        m.contains("same") ||
        (s.keeping && m.contains("v"))
      )
    None => false
  }
}

///|
/// The values of a call `name` (a `stream`'s) for which `f` says true change nothing a frame reads: what takes them
/// hands them on (a decoder's frame, a sound's packet) and keeps what it counts where no build reads it as it comes. So
/// they may be taken as they come, before the frame decides what it does (Client::call_said): a stream of them builds
/// nothing (a remote screen's frames and sound, sfpages' screen_value_quiet). Said once, as the app starts.
pub fn Client::quiet(self : Client, name : String, f : (Json) -> Bool) -> Unit {
  self.quiet_names[name] = f
}

///|
/// Whether the call this client made as `id` is one whose answer nobody reads (Client::call: no on_done, or unread):
/// awaited by nothing, so a scripted run cannot wait for its answer (src/sfreplay/emit.mbt writes no `answered` line
/// for it), and what a test that looks at what a press changed takes as no answer that changes anything
/// (src/sfapp/switches_still_wbtest.mbt). Asked before its answer is taken.
pub fn Client::call_unread(self : Client, id : Int) -> Bool {
  self.unread_calls.contains(id)
}

///|
/// Nobody reads the answer of a call `name` (a call told and let go: `screen.ack`): nothing awaits it (no wait of the
/// runtime's) and it changes nothing a frame reads, so it may be taken as it comes (Client::call_said). Said once, as
/// the app starts.
pub fn Client::unread(self : Client, name : String) -> Unit {
  self.unread_names[name] = true
}

///|
/// Whether call `name`'s answers are taken as they come: said (Client::said) or read by nobody (Client::unread).
pub fn Client::taken_as_they_come(self : Client, name : String) -> Bool {
  self.said_names.contains(name) || self.unread_names.contains(name)
}

///|
/// The answer of a call `name` changes only signals (what is done with it sets them and nothing else a frame reads:
/// a draft's words told, `composer.text`), so it may be taken as it comes (Client::call_said): what read those signals
/// is built again, nothing else; awaited as any call. Said once, as the app starts.
pub fn Client::said(self : Client, name : String) -> Unit {
  self.said_names[name] = true
}

///|
/// Whether message `m` is a call's alone and changes nothing a frame reads but its signals: a value of a call that says
/// it changes nothing (Client::quiet), the answer of one whose answer nobody reads (Client::unread, its wait ended with
/// it) or of one whose answer changes only signals (Client::said),
/// so it may be taken as it comes, before the frame decides what it does (@ui.on_message_said).
pub fn Client::call_said(self : Client, m : Map[String, Json]) -> Bool {
  if m.contains("fatal") || m.contains("auth") {
    return false
  }
  let id = match m.get("id") {
    Some(Number(d, ..)) => d.to_int()
    _ => return false
  }
  if self.subs.contains(id) {
    return false
  }
  if m.contains("ok") || m.contains("error") {
    return (self.unread_calls.contains(id) || self.said_calls.contains(id)) && !self.echo_waits.contains(id)
  }
  match (m.get("value"), self.quiet_calls.get(id)) {
    (Some(v), Some(f)) => self.progress.contains(id) && f(v)
    _ => false
  }
}

///|
/// How many of the ids let go of last are kept by what they were (Client::let_go).
let gone_kept : Int = 64

///|
/// Id `id` let go of (its subscription ended, its stream cancelled), `what` it was: kept among the last `gone_kept`,
/// for what the core still says to it to be counted by (Client::unheld).
fn Client::let_go(self : Client, id : Int, what : String) -> Unit {
  self.let_go_of[id] = what
  if self.let_go_of.length() > gone_kept {
    match self.let_go_of.keys().head() {
      Some(first) => self.let_go_of.remove(first)
      None => ()
    }
  }
}

///|
/// The id of a message that begins `{"id":<digits>,"value":` or `{"id":<digits>,"delta":`, read from its head alone:
/// as the core writes a topic's value, what changed of it, and a call's value before its answer (client/core-ts
/// store.ts `to`, JSON.stringify's order). None: not written so (read whole, as any message).
fn head_id(text : String) -> Int? {
  head_of(text).map(fn(h) { h.0 })
}

///|
/// The id of a message written as head_id reads it, and whether it is a whole value (`{"id":<digits>,"value":`).
fn head_of(text : String) -> (Int, Bool)? {
  let lead = "{\"id\":"
  guard text.has_prefix(lead) else { return None }
  let n = text.length()
  let mut i = lead.length()
  let mut id = 0
  let from = i
  while i < n && i - from < 9 {
    let ch = text.unsafe_get(i).to_int()
    if ch < 48 || ch > 57 {
      break
    }
    id = id * 10 + (ch - 48)
    i += 1
  }
  guard i > from else { return None }
  let rest = text.exact_view(start=i)
  if rest.has_prefix(",\"value\":") {
    Some((id, true))
  } else if rest.has_prefix(",\"delta\":") {
    Some((id, false))
  } else {
    None
  }
}

///|
/// Whether a topic's value, or what changed of it, for subscription `id` may be let be unread as it comes where a
/// whole value of its topic comes after it in the same take (core.mbt's receive_ahead): one held now and not let go
/// of, past its first answer (a first reads what is kept, ends its wait and is told as an answer, @signals.first_told),
/// holding a value and no error, no edit's draft waiting on it (topic_said's). All it would do the whole value does
/// again, all of it in one change: its value, and its keyed lists taken whole (Sub::changed), what read it told once;
/// only its version goes on by one the less.
fn Client::voidable(self : Client, id : Int) -> Bool {
  match self.subs.get(id) {
    Some(s) => !s.ending && s.version > 0 && s.error is None && s.value is Some(_) && !self.drafts_wait(id)
    None => false
  }
}

///|
/// Whether a topic's value, or what changed of it, for subscription `id` taken as it comes reads nothing of another
/// subscription and is taken as it comes all the same (topic_said, Client::later): one voidable, or one let go of
/// (kept unread). What lies between a message let be (Client::voidable) and the whole value that undoes it is these
/// alone.
fn Client::reads_no_other(self : Client, id : Int) -> Bool {
  match self.subs.get(id) {
    Some(s) => s.ending || self.voidable(id)
    None => false
  }
}

///|
/// Whether an edit's draft waits on subscription `id`'s next message (Client::draft_came).
fn Client::drafts_wait(self : Client, id : Int) -> Bool {
  self.echo_waits.values().any(fn(w) { w.0 == id })
}

///|
/// The record's name of a message for subscription `id` let be unread (Client::voidable): `topic <name> voided`.
fn Client::voided_name(self : Client, id : Int) -> String {
  match self.subs.get(id) {
    Some(s) => "topic " + topic_name(s.topic) + " voided"
    None => "voided"
  }
}

///|
/// Whether message `text` is a value, or what changed of it, for a subscription let go of (`ending`), taken unread:
/// told from its head alone, as Client::unheld tells one for an id nothing holds. What it does to that one (its value
/// the one it holds, what changed applied to it) is done as its value is read (Sub::catch_up: one asked from it reads it,
/// it is shown again kept, or another message for it comes that is not one of these), its text kept till then
/// (Sub::later); its version and what it was asked with go on as they would. One nothing asked from and not kept is
/// read by nothing: let be, not kept either. Taking it changes nothing a frame reads, so it builds nothing.
pub fn Client::later(self : Client, text : String) -> Bool {
  guard head_of(text) is Some((id, whole)) else { return false }
  self.later_at(id, whole, text)
}

///|
/// Exact IEEE-754 double integer ceiling (`2^53 - 1`): integers up to this value convert identically through
/// `@json.parse` (`Double::to_int64()`) and direct decimal scanning, covering 16-digit production `conn` IDs
/// (`Math.floor(Date.now() * 1000) + jitter`, e.g. `1795869167405123`).
let max_safe_wire_int : Int64 = 9007199254740991L

///|
/// Compares an ASCII pattern against `text` at UTF-16 code-unit offset `start` without constructing a `StringView`
/// (which would abort if a speculative probe offset lands on a UTF-16 low surrogate).
fn string_matches_at(text : String, start : Int, pat : String) -> Bool {
  let plen = pat.length()
  if start < 0 || start + plen > text.length() {
    return false
  }
  for i = 0; i < plen; i = i + 1 {
    if text.unsafe_get(start + i) != pat.unsafe_get(i) {
      return false
    }
  }
  true
}

///|
/// Reads trailing canonical top-level wire-identity integer fields (`conn`, `authGen`, `vaultGen`) from the end of a
/// compact JSON object emitted by `core-ts` (`{ id, value|delta, ...gen }`), in strictly O(1) time and zero
/// allocations without parsing the payload body.
///
/// Soundness (for valid JSON, as emitted by `core-ts` `JSON.stringify`): because the matched suffix contains only
/// `,"<key>":<digits>` pairs immediately before the final `}` (with no `"`, `}`, `]`, or whitespace), in any valid
/// JSON object starting with `{"id":` those pairs are grammatically guaranteed to be rightmost top-level members of
/// the root object. Malformed bodies are not validated here; if any queued frame fails `@json.parse` later,
/// `Later::now()` fails closed (`None`) so stale `base` is never retained under a newer keep token. Any non-canonical
/// form (whitespace, duplicate tail keys, extra trailing fields, non-integer or out-of-range numbers, or invalid
/// preceding value token) returns `None` so the caller falls back to full `@json.parse`.
fn tail_wire_gen(text : String) -> (Int64?, Int?, Int?)? {
  let n = text.length()
  if n < 4 || text.unsafe_get(n - 1).to_int() != '}'.to_int() {
    return None
  }
  let mut pos = n - 1
  let mut conn : Int64? = None
  let mut auth_gen : Int? = None
  let mut vault_gen : Int? = None
  let mut count = 0
  let ch_0 = '0'.to_int()
  let ch_9 = '9'.to_int()
  let ch_colon = ':'.to_int()
  for _step = 0; _step < 3; _step = _step + 1 {
    let end_digits = pos
    // Hard-bound backward digit scan to 17 chars so worst-case work is strictly O(1) even on adversarial inputs.
    let min_i = if pos > 17 { pos - 17 } else { 0 }
    let mut i = pos - 1
    while i >= min_i {
      let ch = text.unsafe_get(i).to_int()
      if ch >= ch_0 && ch <= ch_9 {
        i -= 1
      } else {
        break
      }
    }
    let start_digits = i + 1
    let dlen = end_digits - start_digits
    if dlen == 0 || dlen > 16 {
      break
    }
    if i < 0 || text.unsafe_get(i).to_int() != ch_colon {
      break
    }
    if string_matches_at(text, i - 7, ",\"conn\"") {
      if conn is Some(_) || (dlen > 1 && text.unsafe_get(start_digits).to_int() == ch_0) {
        return None
      }
      let mut v = 0L
      for j = start_digits; j < end_digits; j = j + 1 {
        v = v * 10L + (text.unsafe_get(j).to_int() - ch_0).to_int64()
      }
      if v > max_safe_wire_int {
        return None
      }
      conn = Some(v)
      pos = i - 7
      count += 1
    } else if string_matches_at(text, i - 10, ",\"authGen\"") {
      if auth_gen is Some(_) || dlen > 9 || (dlen > 1 && text.unsafe_get(start_digits).to_int() == ch_0) {
        return None
      }
      let mut v = 0
      for j = start_digits; j < end_digits; j = j + 1 {
        v = v * 10 + (text.unsafe_get(j).to_int() - ch_0)
      }
      auth_gen = Some(v)
      pos = i - 10
      count += 1
    } else if string_matches_at(text, i - 11, ",\"vaultGen\"") {
      if vault_gen is Some(_) || dlen > 9 || (dlen > 1 && text.unsafe_get(start_digits).to_int() == ch_0) {
        return None
      }
      let mut v = 0
      for j = start_digits; j < end_digits; j = j + 1 {
        v = v * 10 + (text.unsafe_get(j).to_int() - ch_0)
      }
      vault_gen = Some(v)
      pos = i - 11
      count += 1
    } else {
      break
    }
  }
  if count == 0 || pos < 1 {
    return None
  }
  // In valid compact JSON, the token immediately preceding the peeled `,` must end a JSON value.
  let prev = text.unsafe_get(pos - 1).to_int()
  let ok_prev = prev == '}'.to_int() ||
    prev == ']'.to_int() ||
    prev == '"'.to_int() ||
    prev == 'e'.to_int() || // true / false
    prev == 'l'.to_int() || // null
    (prev >= ch_0 && prev <= ch_9)
  if !ok_prev {
    return None
  }
  Some((conn, auth_gen, vault_gen))
}

///|
priv enum WireCheck {
  Fresh
  Stale
  Corrupt
}

///|
/// Checks whether raw wire text `text` is fresh, definitely stale, or unparseable/corrupt for `s` on a handshaked
/// connection (`self.conn_id > 0L`).
///
/// One-sided fast-accept invariant:
/// - `tail_wire_gen(text)` is ONLY used to fast-accept `Fresh` frames in O(1) without parsing the body (if a fast-
///   accepted frame later turns out to be corrupt/truncated when materialized, `Later::now()` fails closed with `None`).
/// - A frame is NEVER classified as `Stale` (which preserves the existing `base` for a subsequent keep receipt `v`)
///   from the tail scan alone unless `s.gen_expired || self.awaiting_auth_sync` is already true: any surface-stale or
///   non-canonical tail falls back to `@json.parse(text)` so a truncated frame whose inner object happened to end in
///   stale-looking fields returns `Corrupt` and invalidates the cached base instead of preserving stale data.
fn Client::text_wire_check(self : Client, text : String, s : Sub) -> WireCheck {
  if s.gen_expired || self.awaiting_auth_sync {
    return Stale
  }
  let name = topic_name(s.topic)
  let is_device = (self.device_global_policy)(name)
  let is_vault = name == "vaults" || name == "vaultItems" || name == "vaultUses"
  match tail_wire_gen(text) {
    Some((conn_opt, ag_opt, vg_opt)) => {
      let has_all_required = conn_opt is Some(_) &&
        (is_device || ag_opt is Some(_)) &&
        (!is_vault || vg_opt is Some(_))
      if has_all_required && !self.msg_stale_fields_resolved(s, is_device, is_vault, conn_opt, ag_opt, vg_opt) {
        return Fresh
      }
    }
    None => ()
  }
  let parsed = @json.parse(text) catch { _ => return Corrupt }
  match parsed {
    Object(m) => if self.msg_stale_for_resolved(m, s, is_device, is_vault) { Stale } else { Fresh }
    _ => Corrupt
  }
}

///|
/// Client::later's, of a message whose head said its id and whether it is a whole value.
fn Client::later_at(self : Client, id : Int, whole : Bool, text : String) -> Bool {
  guard self.subs.get(id) is Some(s) && s.ending else { return false }
  if s.gen_expired || self.awaiting_auth_sync {
    return true
  }
  if !s.keeping && !self.subs.values().any(fn(o) { o.from == Some(id) }) {
    return true
  }
  // (what changed of no value: let be, as Client::take lets it be)
  if !whole && !s.holds() {
    return true
  }
  if self.conn_id > 0L {
    match self.text_wire_check(text, s) {
      Stale => return true
      Corrupt => {
        s.value = None
        s.later = None
        s.held = None
        return true
      }
      Fresh => ()
    }
  }
  let l = match s.later {
    Some(l) => l
    None => {
      let l = { base: s.value, raw: [], whole: false }
      s.later = Some(l)
      l
    }
  }
  if whole {
    l.raw.clear()
    l.whole = true
  }
  l.raw.push(text)
  s.held = None
  s.version = if s.version <= 0 { 1 } else { s.version + 1 }
  true
}

///|
/// What is kept of the subscription looked up by `look` (Client::keep), its value read: None where none is, or what is
/// kept read as nothing (forgotten then).
fn Client::kept_of(self : Client, look : String) -> (Json, String, String)? {
  guard self.kept.get(look) is Some((l, v, name, _)) else { return None }
  match l.now() {
    Some(value) => Some((value, v, name))
    None => {
      self.kept.remove(look)
      None
    }
  }
}

///|
/// Whether message `text` is a value, or what changed, for an id nothing of this client holds (no subscription, one
/// let go of and kept for another's first value neither, no call awaiting its answer, no stream): the core said it
/// before it was told the id was let go of (a topic left as its value was on its way, a stream cancelled), and taking
/// it changes nothing. Told from its head alone, the message not read: one such was read whole twice and the frame
/// built again for it, 13 to 23 ms each reading on a phone (2026-11-10). Counted by what its id was
/// (Client::unheld_said).
pub fn Client::unheld(self : Client, text : String) -> Bool {
  guard head_id(text) is Some(id) else { return false }
  self.unheld_at(id, text)
}

///|
/// Whether message `text`, its head read (Client::unheld, Client::later), is taken unread: for an id nothing holds, or
/// for a subscription let go of (`later` said: not while a conversation is recorded).
pub fn Client::taken_unread(self : Client, text : String, later~ : Bool) -> Bool {
  guard head_of(text) is Some((id, whole)) else { return false }
  self.unheld_at(id, text) || (later && self.later_at(id, whole, text))
}

///|
/// Client::unheld's, of a message whose head said its id.
fn Client::unheld_at(self : Client, id : Int, text : String) -> Bool {
  if self.subs.contains(id) ||
    self.calls.contains(id) ||
    self.progress.contains(id) ||
    self.echo_waits.contains(id) ||
    self.call_waits.contains(id) ||
    self.sub_waits.contains(id) {
    return false
  }
  let what = self.let_go_of.get(id).unwrap_or("?")
  let (k, b) = self.unheld_counts.get(what).unwrap_or((0, 0))
  self.unheld_counts[what] = (k + 1, b + text.length())
  true
}

///|
/// The messages let be unread since this was last asked (Client::unheld), by what their ids were, the most first (of as
/// many, by name): how many and their length in all. Begun again.
pub fn Client::unheld_said(self : Client) -> Array[(String, Int, Int)] {
  let out = self.unheld_counts.to_array().map(fn(e) { (e.0, e.1.0, e.1.1) })
  out.sort_by(fn(a, b) {
    let by = b.1.compare(a.1)
    if by != 0 {
      by
    } else {
      a.0.compare(b.0)
    }
  })
  self.unheld_counts.clear()
  out
}

///|
/// One message from the core, as its JSON text. False when it is not JSON.
pub fn Client::receive(self : Client, text : String) -> Bool {
  if self.later(text) {
    return true
  }
  let msg = @json.parse(text) catch { _ => return false }
  self.receive_json(msg)
  true
}

///|
/// One message from the core, and the bytes beside it if it has any.
pub fn Client::receive_json(
  self : Client,
  msg : Json,
  bytes? : Bytes? = None,
) -> Unit {
  self.beside = bytes
  self.take(msg)
  self.beside = None
}

///|
fn Client::take_auth(self : Client, auth : Map[String, Json]) -> Unit {
  let conn = match auth.get("conn") {
    Some(Number(d, ..)) => d.to_int64()
    _ => return
  }
  let was_restarting = self.awaiting_auth_sync
  if was_restarting {
    // During restart, ignore incremental boundary messages or stale/same-conn snapshots from the old Core;
    // only accept a strictly newer Core's complete `{ auth }` snapshot (`conn > min_restart_conn`, with
    // `scopes` and `vaults`) and replace all generation state wholesale.
    guard auth.contains("scopes") && auth.contains("vaults") && conn > self.min_restart_conn else { return }
    let global = match auth.get("global") {
      Some(Number(d, ..)) => d.to_int()
      _ => 1
    }
    let agg = match auth.get("aggregate") {
      Some(Number(d, ..)) => d.to_int()
      _ => global
    }
    let vault_global = match auth.get("vaultGlobal") {
      Some(Number(d, ..)) => d.to_int()
      _ => 1
    }
    self.conn_id = conn
    self.full_handshake_done = auth.get("scopes") is Some(_)
    self.min_restart_conn = 0L
    self.global_auth_gen = global
    self.aggregate_auth_gen = if agg > global { agg } else { global }
    self.vault_global_gen = vault_global
    self.workspace_auth_gen.clear()
    self.vault_gen.clear()
    self.mask_entries.clear()
    self.recompute_mask_watermarks()
    match auth.get("scopes") {
      Some(Object(scopes)) =>
        for ws, val in scopes {
          match val {
            Number(d, ..) => self.workspace_auth_gen[ws] = d.to_int()
            _ => ()
          }
        }
      _ => ()
    }
    match auth.get("vaults") {
      Some(Object(vaults)) =>
        for k, val in vaults {
          match val {
            Number(d, ..) => self.vault_gen[k] = d.to_int()
            _ => ()
          }
        }
      _ => ()
    }
    self.awaiting_auth_sync = false
    self.invalidate_scope(Global)
    self.reask_after_restart()
    return
  }
  // Monotonic non-regression guard: ignore late/reordered auth messages from older connections.
  if conn < self.conn_id {
    return
  }
  let first_handshake = self.conn_id == 0L
  if conn > self.conn_id {
    self.conn_id = conn
  }
  match auth.get("aggregate") {
    Some(Number(d, ..)) => {
      let ag = d.to_int()
      if ag > self.aggregate_auth_gen {
        self.aggregate_auth_gen = ag
      }
    }
    _ => ()
  }
  let global = match auth.get("global") {
    Some(Number(d, ..)) => d.to_int()
    _ => 0
  }
  let mut global_bumped = false
  if global > self.global_auth_gen {
    self.global_auth_gen = global
    global_bumped = true
    if global > self.masked_global_gen {
      self.masked_global_gen = 0
    }
    if !first_handshake {
      self.invalidate_scope(Global)
    }
  }
  match auth.get("vaultGlobal") {
    Some(Number(d, ..)) => {
      let vg = d.to_int()
      if vg > self.vault_global_gen {
        self.vault_global_gen = vg
        if vg > self.masked_vault_global_gen {
          self.masked_vault_global_gen = 0
        }
        if !first_handshake {
          self.invalidate_scope(VaultAll)
        }
      }
    }
    _ => ()
  }
  match auth.get("vaultAll") {
    Some(True) => {
      let vg = match auth.get("vaultGen") {
        Some(Number(d, ..)) => d.to_int()
        _ => self.vault_global_gen + 1
      }
      if vg > self.vault_global_gen {
        self.vault_global_gen = vg
        if vg > self.masked_vault_global_gen {
          self.masked_vault_global_gen = 0
        }
        self.masked_vault_gen.clear()
        if !first_handshake {
          self.invalidate_scope(VaultAll)
        }
      }
      if first_handshake {
        self.finish_first_handshake()
      }
      return
    }
    _ => ()
  }
  match (auth.get("workspace"), auth.get("vault"), auth.get("vaultGen")) {
    (Some(String(ws)), Some(String(v)), Some(Number(d, ..))) => {
      let vg = d.to_int()
      let key = ws + "/" + v
      let prev = self.vault_gen.get(key).unwrap_or(0)
      if vg > prev {
        self.vault_gen[key] = vg
        if vg > self.masked_vault_gen.get(key).unwrap_or(0) {
          self.masked_vault_gen.remove(key)
        }
        let prev_ws = self.vault_gen.get(ws).unwrap_or(0)
        if vg > prev_ws {
          self.vault_gen[ws] = vg
          if vg > self.masked_vault_gen.get(ws).unwrap_or(0) {
            self.masked_vault_gen.remove(ws)
          }
        }
        if !first_handshake {
          self.invalidate_scope(Vault(ws, v))
        }
        match auth.get("dependentWorkspaces") {
          Some(Array(deps)) =>
            for dep in deps {
              match dep {
                String(dep_ws) => {
                  let prev_dep = self.vault_gen.get(dep_ws).unwrap_or(0)
                  if vg > prev_dep {
                    self.vault_gen[dep_ws] = vg
                    if vg > self.masked_vault_gen.get(dep_ws).unwrap_or(0) {
                      self.masked_vault_gen.remove(dep_ws)
                    }
                  }
                  if !first_handshake {
                    self.invalidate_scope(VaultWorkspace(dep_ws))
                  }
                }
                _ => ()
              }
            }
          _ => ()
        }
      }
      if first_handshake {
        self.finish_first_handshake()
      }
      return
    }
    _ => ()
  }
  match (auth.get("workspace"), auth.get("authGen")) {
    (Some(String(ws)), Some(Number(d, ..))) => {
      let ag = d.to_int()
      let prev = self.workspace_auth_gen.get(ws).unwrap_or(0)
      let ws_advanced = ag > prev
      if ws_advanced {
        self.workspace_auth_gen[ws] = ag
        if ag > self.masked_ws_gen.get(ws).unwrap_or(0) {
          self.masked_ws_gen.remove(ws)
        }
        if !first_handshake {
          self.invalidate_scope(Workspace(ws))
        }
      }
      // Merge cross-workspace `dependentVaultGens` independently of `ag > prev` so out-of-order
      // updates still advance each dependent workspace's own vault watermark.
      match auth.get("dependentVaultGens") {
        Some(Object(dep_vgs)) =>
          for dep_ws, val in dep_vgs {
            match val {
              Number(dvg, ..) => {
                let vg = dvg.to_int()
                let prev_dep = self.vault_gen.get(dep_ws).unwrap_or(0)
                if vg > prev_dep {
                  self.vault_gen[dep_ws] = vg
                  if !first_handshake {
                    self.invalidate_scope(VaultWorkspace(dep_ws))
                  }
                }
              }
              _ => ()
            }
          }
        _ =>
          if ws_advanced && !first_handshake {
            match auth.get("dependentWorkspaces") {
              Some(Array(deps)) =>
                for dep in deps {
                  match dep {
                    String(dep_ws) => self.invalidate_scope(VaultWorkspace(dep_ws))
                    _ => ()
                  }
                }
              _ => ()
            }
          }
      }
      if first_handshake {
        self.finish_first_handshake()
      }
      return
    }
    _ => ()
  }
  let first_full = !self.full_handshake_done
  if auth.get("scopes") is Some(_) || auth.get("vaults") is Some(_) {
    self.full_handshake_done = true
  }
  match auth.get("scopes") {
    Some(Object(scopes)) =>
      for ws, val in scopes {
        match val {
          Number(d, ..) => {
            let ag = d.to_int()
            let prev = self.workspace_auth_gen.get(ws).unwrap_or(0)
            if ag > prev {
              self.workspace_auth_gen[ws] = ag
              if ag > self.masked_ws_gen.get(ws).unwrap_or(0) {
                self.masked_ws_gen.remove(ws)
              }
              if !first_handshake && !global_bumped && !(first_full && prev == 0) {
                self.invalidate_scope(Workspace(ws))
              }
            }
          }
          _ => ()
        }
      }
    _ => ()
  }
  match auth.get("vaults") {
    Some(Object(vaults)) =>
      for k, val in vaults {
        match val {
          Number(d, ..) => {
            let vg = d.to_int()
            let prev = self.vault_gen.get(k).unwrap_or(0)
            if vg > prev {
              self.vault_gen[k] = vg
              if vg > self.masked_vault_gen.get(k).unwrap_or(0) {
                self.masked_vault_gen.remove(k)
              }
              if !first_handshake && !(first_full && prev == 0) {
                match k.find("/") {
                  Some(i) => self.invalidate_scope(Vault(k[:i].to_owned(), k[i + 1:].to_owned()))
                  None => self.invalidate_scope(VaultWorkspace(k))
                }
              }
            }
          }
          _ => ()
        }
      }
    _ => ()
  }
  if first_handshake {
    self.finish_first_handshake()
  }
}

///|
fn Client::finish_first_handshake(self : Client) -> Unit {
  // First handshake records baseline connection/generations; for any non-device-global sub that already
  // holds a non-kept (`version != -2`) pre-handshake value, clear and re-ask it under the authoritative
  // `conn_id` rather than silently stamping untrusted pre-handshake data as belonging to this connection.
  for _, s in self.subs {
    if !s.ending {
      s.sub_conn = self.conn_id
      s.sub_auth_gen = self.current_auth_gen(s.topic)
      s.sub_vault_gen = self.current_vault_gen(s.topic)
      let name = topic_name(s.topic)
      if !(self.device_global_policy)(name) && s.value is Some(_) && !(name == "draft" && s.version == -2) {
        s.value = None
        s.held = None
        s.told = None
        s.later = None
        s.version = 0
        s.changed()
        self.ask(s)
      }
    }
  }
  for entry in self.auth_listeners.copy() {
    (entry.1)(Global)
  }
}

///|
fn Client::reask_after_restart(self : Client) -> Unit {
  let subs = self.subs.values().filter(fn(s) { !s.ending }).to_array()
  subs.sort_by_key(fn(s) { s.id })
  for s in subs {
    s.sub_conn = self.conn_id
    s.sub_auth_gen = self.current_auth_gen(s.topic)
    s.sub_vault_gen = self.current_vault_gen(s.topic)
    self.ask(s)
  }
}

///|
/// Checks wire-identity staleness against pre-resolved `is_device` / `is_vault` flags.
/// Precondition: caller has already checked `s.gen_expired || self.awaiting_auth_sync`.
fn Client::msg_stale_fields_resolved(
  self : Client,
  s : Sub,
  is_device : Bool,
  is_vault : Bool,
  conn_opt : Int64?,
  auth_gen_opt : Int?,
  vault_gen_opt : Int?,
) -> Bool {
  if self.conn_id > 0L {
    match conn_opt {
      Some(c) if c == self.conn_id => ()
      _ => return true
    }
    let mut ag = 0
    if !is_device {
      let cur = self.current_auth_gen(s.topic)
      match auth_gen_opt {
        Some(a) => {
          ag = a
          if cur > 0 && ag < cur {
            return true
          }
          if !is_vault && s.masked && ag <= s.masked_auth_gen {
            return true
          }
        }
        None => return true
      }
    }
    let mut vg = 0
    if is_vault {
      let cur = self.current_vault_gen(s.topic)
      match vault_gen_opt {
        Some(v) => {
          vg = v
          if cur > 0 && vg < cur {
            return true
          }
          if s.masked && vg <= s.masked_vault_gen {
            return true
          }
        }
        None => return true
      }
    }
    if !is_device && self.is_topic_masked(s.topic, ag, vg) {
      return true
    }
  } else {
    if !is_device && self.is_topic_masked(s.topic, self.current_auth_gen(s.topic), self.current_vault_gen(s.topic)) {
      return true
    }
    match auth_gen_opt {
      Some(a) => {
        let cur = self.current_auth_gen(s.topic)
        if cur > 0 && a < cur {
          return true
        }
      }
      None => ()
    }
    match vault_gen_opt {
      Some(v) => {
        let cur = self.current_vault_gen(s.topic)
        if cur > 0 && v < cur {
          return true
        }
      }
      None => ()
    }
  }
  false
}

///|
/// Extracts wire-identity fields from a parsed JSON object and checks staleness against pre-resolved flags.
/// Precondition: caller has already checked `s.gen_expired || self.awaiting_auth_sync`.
fn Client::msg_stale_for_resolved(
  self : Client,
  m : Map[String, Json],
  s : Sub,
  is_device : Bool,
  is_vault : Bool,
) -> Bool {
  let conn_opt = match m.get("conn") {
    Some(Number(d, ..)) => Some(d.to_int64())
    _ => None
  }
  let auth_gen_opt = match m.get("authGen") {
    Some(Number(d, ..)) => Some(d.to_int())
    _ => None
  }
  let vault_gen_opt = match m.get("vaultGen") {
    Some(Number(d, ..)) => Some(d.to_int())
    _ => None
  }
  self.msg_stale_fields_resolved(s, is_device, is_vault, conn_opt, auth_gen_opt, vault_gen_opt)
}

///|
fn Client::msg_stale_for(self : Client, m : Map[String, Json], s : Sub) -> Bool {
  if s.gen_expired || self.awaiting_auth_sync {
    return true
  }
  let name = topic_name(s.topic)
  let is_device = (self.device_global_policy)(name)
  let is_vault = name == "vaults" || name == "vaultItems" || name == "vaultUses"
  self.msg_stale_for_resolved(m, s, is_device, is_vault)
}

///|
fn Client::take(self : Client, msg : Json) -> Unit {
  guard msg is Object(m) else { return }
  match m.get("auth") {
    Some(Object(auth)) => {
      self.take_auth(auth)
      return
    }
    _ => ()
  }
  match m.get("fatal") {
    Some(reason) => {
      self.fatal = Some(
        match reason {
          String(s) => s
          r => r.stringify()
        },
      )
      self.fatal_said.set(self.fatal_said.untracked() + 1)
      // What was asked of this core is not answered by the next one.
      let calls = self.calls.to_array()
      self.calls.clear()
      self.unread_calls.clear()
      self.said_calls.clear()
      self.echo_waits.clear()
      for c in calls {
        self.end_call_wait(c.0)
      }
      // the subscriptions wait for the next core (restarted asks them again)
      let subs = self.sub_waits.keys().collect()
      for id in subs {
        self.end_sub_wait(id)
      }
      // (in the app's words; the reason is the core's own, on_failed)
      let err = Json::object({
        "code": Json::string("core_restarted"),
        "message": Json::string(restarted_text.val),
      })
      for c in calls {
        (c.1)(Err(err))
      }
      self.version += 1
      return
    }
    None => ()
  }
  let id = match m.get("id") {
    Some(Number(d, ..)) => d.to_int()
    _ => return
  }
  match self.subs.get(id) {
    Some(s) if s.ending => {
      // Drop any late/reordered message belonging to an expired or superseded generation.
      if self.msg_stale_for(m, s) {
        if m.contains("v") {
          self.subs.remove(id)
          self.let_go(id, "topic " + topic_name(s.topic))
        }
        return
      }
      // (let go of keeping its value: the core's last word of it, the version of what it holds now, kept unread)
      if s.keeping && m.get("v") is Some(said) {
        self.subs.remove(id)
        self.let_go(id, "topic " + topic_name(s.topic))
        // (one shown as kept and let go of before the core's first answer holds no value of the core's: none kept)
        match said {
          String(v) if s.version > 0 && s.holds() =>
            self.keep_value(s, s.later.unwrap_or({ base: s.value, raw: [], whole: false }), v)
          _ => ()
        }
        return
      }
      // (what came for it unread before this, read first: what this does, it does to what those did)
      s.catch_up()
      // (let go of, kept as what one asked from it reads, or as what is kept: its value as the core has it)
      // (one shown as kept: the core's `same` says what it holds is the core's, what changed applies to it)
      match (m.get("value"), m.get("delta"), m.get("error"), s.value) {
        (_, _, Some(_), _) => s.value = None
        (Some(v), _, _, _) => s.value = Some(v)
        (_, Some(Array(ops)), _, Some(v)) => s.value = Some(apply_delta(v, ops))
        _ => if !(m.get("same") is Some(True)) { return }
      }
      s.held = None
      s.version = if s.version <= 0 { 1 } else { s.version + 1 }
    }
    Some(s) => {
      if self.msg_stale_for(m, s) {
        return
      }
      s.masked = false
      match m.get("conn") {
        Some(Number(d, ..)) => s.sub_conn = d.to_int64()
        _ => ()
      }
      match m.get("authGen") {
        Some(Number(d, ..)) => s.sub_auth_gen = d.to_int()
        _ => ()
      }
      match m.get("vaultGen") {
        Some(Number(d, ..)) => s.sub_vault_gen = d.to_int()
        _ => ()
      }
      // (taken whole unless it is a delta to the value it holds: what its keyed lists take)
      s.told = None
      if m.get("waiting") is Some(True) && s.value is None && s.error is None {
        // (no value of it yet: what shows it shows what is to come, the core's wait for it going on)
        s.waiting = true
        self.version += 1
        s.changes.set(-2)
        return
      }
      // (its first message: asked with the version of the value kept, that one, the core may say, is its value still.
      // Only the first looks: what is kept matters to nothing after it. One shown as kept was asked with what it holds)
      // (read only where the core's answer says it is what the value is, or what changed from: a whole value taken in
      // its place leaves it unread)
      let first = s.version <= 0 && s.error is None
      let entry = if first {
        let k = self.kept.get(s.look)
        self.kept.remove(s.look)
        k
      } else {
        None
      }
      let held = if first { s.held } else { None }
      let kept = fn() -> Json? {
        match held {
          Some(h) => Some(h)
          None => entry.bind(fn(e) { e.0.now() })
        }
      }
      s.held = None
      if m.get("same") is Some(True) {
        match kept() {
          Some(v) => {
            s.value = Some(v)
            s.error = None
          }
          None => {
            // (none kept by now, forgotten for more of its name let go of since: asked again, whole)
            self.ask(s)
            return
          }
        }
      } else {
      match (m.get("value"), m.get("delta"), m.get("error")) {
        (_, _, Some(e)) => {
          // The topic could not be read: the next message is a whole value, not a delta.
          s.value = None
          s.error = Some(e)
        }
        (Some(v), _, _) => {
          s.value = Some(v)
          s.error = None
        }
        (_, Some(Array(ops)), _) =>
          match (s.value, m.get("from")) {
            (Some(v), _) if s.version >= 0 => {
              s.value = Some(apply_delta(v, ops))
              s.told = Some(ops)
            }
            // (shown as kept: its first answer changes what it was asked with, or the whole of it comes)
            (Some(_), _) if m.get("kept") is Some(True) =>
              match kept() {
                Some(v) => s.value = Some(apply_delta(v, ops))
                None => {
                  self.ask(s)
                  return
                }
              }
            (Some(_), _) => return
            // its first value, as what changed from the value kept as it was let go of (asked with its version)
            (None, _) if m.get("kept") is Some(True) =>
              match kept() {
                Some(v) => s.value = Some(apply_delta(v, ops))
                None => {
                  // (none kept by now, forgotten for more of its name let go of since: asked again, whole)
                  self.ask(s)
                  return
                }
              }
            // its first value, as what changed from what another of its subscriptions has
            (None, Some(Number(f, ..))) =>
              match self.subs.get(f.to_int()).bind(fn(o) {
                o.catch_up()
                o.value
              }) {
                Some(v) => s.value = Some(apply_delta(v, ops))
                None => {
                  // (that one not had: asked again, whole)
                  s.from = None
                  self.ask(s)
                  return
                }
              }
            (None, _) => return
          }
        _ => return
      }
      }
      self.came_from(s)
      s.waiting = false
      s.value_generation = self.generation
      match self.timing {
        Some(f) if s.version <= 0 => f(id, topic_name(s.topic), s.value, true)
        _ => ()
      }
      // (shown as kept till now, version -2: its first answer is the core's first)
      let first = s.version <= 0
      s.version = if first { 1 } else { s.version + 1 }
      self.version += 1
      // (its first value an answer: @signals.first_told)
      if first {
        @signals.first_told(fn() { s.changed() })
      } else {
        s.changed()
      }
      self.end_sub_wait(id)
      self.draft_came(id)
    }
    None =>
      // A call's answer; a value before it says how it goes (to a `stream`'s `on_value`)
      match (m.get("ok"), m.get("error"), m.get("value")) {
        (Some(ok), _, _) => {
          let mut stale = false
          match self.call_auth_ctx.get(id) {
            Some((c_conn, c_name, c_ws, c_vault, c_auth_gen, c_vault_gen, is_read_or_stream)) if is_read_or_stream => {
              // Enforce strict generation match (and reject missing wire gen fields) ONLY for protected
              // plaintext reads & streams. Committed writes (`vault.lock`, `auth.signOut`, `chat.send`)
              // are validated by Core before execution and must never be falsely turned into `auth_stale`.
              if self.awaiting_auth_sync {
                stale = true
              }
              if self.conn_id > 0L && c_conn != self.conn_id {
                stale = true
              }
              let cur_auth = self.auth_gen_of(workspace=c_ws)
              if cur_auth > 0 && c_auth_gen < cur_auth {
                stale = true
              }
              let is_vault_read = c_name.has_prefix("vault.") && c_name != "vault.lock"
              let cur_vault = if is_vault_read { self.vault_gen_of(c_ws, vault=c_vault) } else { 0 }
              if is_vault_read && cur_vault > 0 && c_vault_gen < cur_vault {
                stale = true
              }
              if self.conn_id > 0L {
                match m.get("conn") {
                  Some(Number(d, ..)) if d.to_int64() == self.conn_id => ()
                  _ => stale = true
                }
                let mut wire_ag = c_auth_gen
                match m.get("authGen") {
                  Some(Number(d, ..)) => {
                    wire_ag = d.to_int()
                    if cur_auth > 0 && wire_ag < cur_auth {
                      stale = true
                    }
                  }
                  _ => stale = true
                }
                let mut wire_vg = c_vault_gen
                if is_vault_read {
                  match m.get("vaultGen") {
                    Some(Number(d, ..)) => {
                      wire_vg = d.to_int()
                      if cur_vault > 0 && wire_vg < cur_vault {
                        stale = true
                      }
                    }
                    _ => stale = true
                  }
                }
                if self.is_call_masked(c_name, c_ws, c_vault, wire_ag, wire_vg) {
                  stale = true
                }
              }
            }
            _ => ()
          }
          if stale {
            self.answer(id, Err(auth_stale_json()))
          } else {
            self.answer(id, Ok(ok))
          }
        }
        (None, Some(e), _) => self.answer(id, Err(e))
        (None, None, Some(v)) =>
          match self.progress.get(id) {
            Some(f) => {
              let mut stale = self.awaiting_auth_sync
              match self.call_auth_ctx.get(id) {
                Some((c_conn, c_name, c_ws, c_vault, c_auth_gen, c_vault_gen, _)) if self.conn_id > 0L => {
                  if c_conn != self.conn_id {
                    stale = true
                  }
                  let cur_auth = self.auth_gen_of(workspace=c_ws)
                  if is_shell_tapped_screen_progress(c_name, m, v) {
                    if cur_auth > 0 && c_auth_gen != cur_auth {
                      stale = true
                    }
                    if self.is_call_masked(c_name, c_ws, c_vault, c_auth_gen, c_vault_gen) {
                      stale = true
                    }
                  } else {
                    match m.get("conn") {
                      Some(Number(d, ..)) if d.to_int64() == self.conn_id => ()
                      _ => stale = true
                    }
                    let mut wire_ag = c_auth_gen
                    match m.get("authGen") {
                      Some(Number(d, ..)) => {
                        wire_ag = d.to_int()
                        if cur_auth > 0 && wire_ag != cur_auth {
                          stale = true
                        }
                      }
                      _ => stale = true
                    }
                    let is_vault = c_name.has_prefix("vault.") && c_name != "vault.lock"
                    let mut wire_vg = c_vault_gen
                    if is_vault {
                      let cur_vault = self.vault_gen_of(c_ws, vault=c_vault)
                      match m.get("vaultGen") {
                        Some(Number(d, ..)) => {
                          wire_vg = d.to_int()
                          if cur_vault > 0 && wire_vg != cur_vault {
                            stale = true
                          }
                        }
                        _ => stale = true
                      }
                    }
                    if self.is_call_masked(c_name, c_ws, c_vault, wire_ag, wire_vg) {
                      stale = true
                    }
                  }
                }
                _ => ()
              }
              if stale {
                (self.send)(Json::object({ "id": Json::number(id.to_double()), "cancel": Json::boolean(true) }).stringify())
                self.answer(id, Err(auth_stale_json()))
              } else {
                self.version += 1
                f(v, self.beside)
              }
            }
            None => ()
          }
        _ => ()
      }
  }
}

///|
/// What a message of the core's is, for the performance record: `topic <name> value|delta|error|waiting` (a subscription's),
/// `answer <call>` (a call's answer), `progress <call>` (a value before it), `?` else.
pub fn Client::perf_name(self : Client, msg : Json) -> String {
  guard msg is Object(m) else { return "?" }
  let id = match m.get("id") {
    Some(Number(d, ..)) => d.to_int()
    _ => return if m.contains("fatal") { "fatal" } else { "?" }
  }
  match self.subs.get(id) {
    Some(s) => {
      let how = if m.contains("error") {
        "error"
      } else if m.contains("value") {
        "value"
      } else if m.contains("waiting") {
        "waiting"
      } else if m.contains("same") {
        "same"
      } else if m.contains("v") {
        "kept"
      } else {
        "delta"
      }
      "topic \{topic_name(s.topic)} \{how}"
    }
    None => {
      let name = self.perf_calls.get(id).unwrap_or("?")
      if m.contains("ok") || m.contains("error") {
        self.perf_calls.remove(id)
        "answer " + name
      } else {
        "progress " + name
      }
    }
  }
}

///|
/// No name kept of a call nothing more comes of (the record turned off): a call still answering keeps its own, for what
/// its progress is in a hang (`progress ?` once each summary forgot them all, 2026-11-10).
pub fn Client::perf_forget(self : Client) -> Unit {
  let gone = self.perf_calls.keys().filter(fn(id) { !self.calls.contains(id) }).to_array()
  for id in gone {
    self.perf_calls.remove(id)
  }
}

///|
fn Client::answer(self : Client, id : Int, r : Result[Json, Json]) -> Unit {
  self.call_auth_ctx.remove(id)
  match self.call_view.get(id) {
    Some(v) => {
      self.call_view.remove(id)
      match self.view_workspaces.get(v) {
        Some((ws, owner_id)) if owner_id == id =>
          if self.masked_global_gen == 0 && self.masked_ws_gen.get(ws).unwrap_or(0) == 0 {
            self.view_workspaces.remove(v)
          }
        _ => ()
      }
    }
    None => ()
  }
  self.unread_calls.remove(id)
  self.said_calls.remove(id)
  match self.echo_waits.get(id) {
    // (an edit answered before its draft came: awaited still, until it does; refused: nothing to come)
    Some((sub, _, false)) if r is Ok(_) => self.echo_waits[id] = (sub, true, false)
    Some(_) => {
      self.echo_waits.remove(id)
      self.end_call_wait(id)
    }
    None => self.end_call_wait(id)
  }
  match self.calls.get(id) {
    Some(f) => {
      self.calls.remove(id)
      self.version += 1
      f(r)
    }
    None => ()
  }
}

///|
/// After the core was started again (a fatal): every subscription asked of the new core, under its own id. Their
/// values stay until the new core's first value replaces them.
pub fn Client::restarted(self : Client) -> Unit {
  // A web worker can rejoin without a preceding fatal. Its former core cannot answer the calls it held.
  let calls = self.calls.to_array()
  calls.sort_by_key(fn(c) { c.0 })
  self.calls.clear()
  self.call_auth_ctx.clear()
  self.progress.clear()
  self.quiet_calls.clear()
  self.unread_calls.clear()
      self.said_calls.clear()
  self.echo_waits.clear()
  @signals.start_batch()
  self.generation += 1
  self.fatal = None
  self.fatal_said.set(self.fatal_said.untracked() + 1)
  let err : Json = { "code": "core_restarted", "message": Json::string(restarted_text.val) }
  for c in calls {
    self.end_call_wait(c.0)
    (c.1)(Err(err))
  }
  // (a new core has none of them: those let go of are sealed and gone, each asked whole)
  for s in self.subs.values().filter(fn(s) { s.ending }).to_array() {
    s.keeping = false
    s.gen_expired = true
    s.value = None
    s.held = None
    s.later = None
    self.subs.remove(s.id)
  }
  if self.conn_id > 0L {
    self.min_restart_conn = self.conn_id
    self.kept.clear()
    self.mask_entries.clear()
    self.recompute_mask_watermarks()
    self.awaiting_auth_sync = true
    for pair in self.auth_listeners.copy() {
      (pair.1)(Global)
    }
  }
  let subs = self.subs.values().to_array()
  subs.sort_by_key(fn(s) { s.id })
  for s in subs {
    s.from = None
    s.held = None
    let name = topic_name(s.topic)
    // On an auth-synced restart, immediately clear ALL non-device-global active subs (not only sensitive/vault)
    // so stale values never remain on screen while awaiting the new Core's full `{ auth }` snapshot.
    if (self.awaiting_auth_sync && !(self.device_global_policy)(name)) ||
      (self.sensitive_policy)(name, s.topic) ||
      topic_matches_scope_with(s.topic, VaultAll, self.device_global_policy) {
      s.value = None
      s.error = None
      s.later = None
      s.told = None
      s.version = 0
      s.changed()
    }
    // When auth-synced, wait for the new Core's authoritative `{ auth }` snapshot before re-asking
    // so cross-generation subs are reconciled and never blindly re-subscribed with stale values.
    if !self.awaiting_auth_sync {
      self.ask(s)
    }
  }
  match self.reports {
    Some(p) => self.call("client.reports", params=p) |> ignore
    None => ()
  }
  for focus in [self.focus, self.focus_chat] {
    match focus {
      Some(p) => self.call("client.focus", params=p) |> ignore
      None => ()
    }
  }
  @signals.end_batch()
}

///|
/// Nothing kept of what was let go of (Client::keep): asked again, each is asked whole, nothing shown before the core
/// answers. As the one signed in changes (sfcore's accounts_told): what one person was shown is never shown to another.
pub fn Client::forget_kept(self : Client) -> Unit {
  self.kept.clear()
  // (those let go of whose version the core has not said yet keep nothing either; seal o.keeping)
  for _, s in self.subs {
    if s.keeping {
      s.keeping = false
      s.gen_expired = true
      s.value = None
      s.held = None
      s.later = None
    }
  }
}

///|
/// Everything forgotten, as a new client: no subscription, no call waiting, ids from 1 (a Replay attached to the
/// app's client starts it so).
pub fn Client::reset(self : Client) -> Unit {
  // Clear the old client before telling readers: a live reader may immediately subscribe again.
  let ended = self.subs.values().to_array()
  ended.sort_by_key(fn(s) { s.id })
  let calls = self.calls.to_array()
  calls.sort_by_key(fn(c) { c.0 })
  let call_waits = self.call_waits.values().to_array()
  let sub_waits = self.sub_waits.values().to_array()
  @signals.start_batch()
  self.epoch += 1
  self.generation += 1
  self.subs.clear()
  self.by_key.clear()
  self.calls.clear()
  self.call_auth_ctx.clear()
  self.progress.clear()
  self.quiet_calls.clear()
  self.unread_calls.clear()
      self.said_calls.clear()
  self.echo_waits.clear()
  self.call_waits.clear()
  self.sub_waits.clear()
  self.focus = None
  self.focus_chat = None
  self.reports = None
  self.kept.clear()
  self.conn_id = 0L
  self.min_restart_conn = 0L
  self.global_auth_gen = 0
  self.aggregate_auth_gen = 1
  self.workspace_auth_gen.clear()
  self.vault_gen.clear()
  self.vault_global_gen = 0
  self.awaiting_auth_sync = false
  self.mask_entries.clear()
  self.next_mask_id = 1
  self.view_workspaces.clear()
  self.call_view.clear()
  self.recompute_mask_watermarks()
  self.call_auth_ctx.clear()
  self.next_id = 1
  self.beside = None
  self.version = 0
  self.fatal = None
  for ticket in call_waits {
    (self.end_wait)(ticket)
  }
  for ticket in sub_waits {
    (self.end_wait)(ticket)
  }
  for s in ended {
    s.clear_retirement_watch()
    s.changed(ended=true)
  }
  // A call on the former client can never answer on the new one. Complete it so its optimistic state can settle.
  let err : Json = { "code": "core_restarted", "message": Json::string(restarted_text.val) }
  for c in calls {
    (c.1)(Err(err))
  }
  @signals.end_batch()
}

///|
/// A message for the subscription `sub`: the edits of its draft answered by now are over (their tickets given back),
/// those not answered yet have seen it come.
fn Client::draft_came(self : Client, sub : Int) -> Unit {
  let over = []
  let seen = []
  for id, w in self.echo_waits {
    let (s, answered, _) = w
    if s == sub {
      if answered {
        over.push(id)
      } else {
        seen.push(id)
      }
    }
  }
  for id in seen {
    self.echo_waits[id] = (sub, false, true)
  }
  for id in over {
    self.echo_waits.remove(id)
    self.end_call_wait(id)
  }
}

///|
/// What a call in flight as the core failed says (StillFailCore.restartedText: the app's 核心已重启，请重试), set by the
/// app as it starts.
// kept across runs: the app's words, set once as it starts
pub let restarted_text : Ref[String] = { val: "The core restarted; try again" }

///|
/// The value of subscription `s` kept as it was let go of, `v` the version the core says it is (Client::keep): the
/// oldest of its topic's name forgotten past what `keeps` says of it, the oldest of all past `kept_most`.
fn Client::keep_value(self : Client, s : Sub, value : Later, v : String) -> Unit {
  let name = topic_name(s.topic)
  if s.gen_expired || (self.sensitive_policy)(name, s.topic) {
    return
  }
  let stored : Later = if name == "profiles" || name == "station" || name == "stationPart" {
    match value.now() {
      Some(j) => { base: Some((self.kept_sanitizer)(name, j)), raw: [], whole: false }
      None => return
    }
  } else {
    value
  }
  self.kept.remove(s.look)
  self.kept[s.look] = (stored, v, name, s.topic)
  let most = (self.keeps)(name, s.topic)
  let of_name = self.kept.iter().filter(fn(kv) { kv.1.2 == name }).map(fn(kv) { kv.0 }).collect()
  for i in 0..<(of_name.length() - most) {
    self.kept.remove(of_name[i])
  }
  if self.kept.length() > (self.kept_most)() {
    match self.kept.keys().head() {
      Some(first) => self.kept.remove(first)
      None => ()
    }
  }
}

///|
/// Native `client/shell/src/screen_tap.rs` (`istream.tap`) forwards tapped remote-screen media/cursor
/// frames directly to the app as `{"id": <call>, "value": {<kind>: ...}}` bypassing Core JS, so those
/// envelopes omit wire `conn`/`authGen`. Accept them only for an active `screen.view` call whose own
/// `(conn, authGen)` and mask state are still current.
fn is_shell_tapped_screen_progress(name : String, m : Map[String, Json], v : Json) -> Bool {
  if name != "screen.view" || m.length() != 2 || !m.contains("id") || !m.contains("value") {
    return false
  }
  match v {
    Object(vo) if vo.length() == 1 =>
      vo.contains("config") ||
      vo.contains("frame") ||
      vo.contains("audioConfig") ||
      vo.contains("audio") ||
      vo.contains("cursor")
    _ => false
  }
}
