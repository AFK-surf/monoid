// The topics the UIs can subscribe to, each by its wire name with the params it takes: a plain table with nothing of a
// runtime, read by both cores' checks (`pion/client-core/scripts/coverage-ledger.mjs`,
// `pion/client-core/test/sfreplay-audit.test.mjs`) and by `client/core-ts/src/protocol.ts`, which parses topics by it.

export type Param = "string" | "u64" | "u32" | "u16" | "bool" | "object";
/// How each param is kept: `req` must be given; `def` is filled in when absent (and always sent); `opt` is null when
/// absent and sent so; `skip` is left out when absent (`skip_serializing_if`); `skipFalse`, a bool left out when false.
export type Spec = Record<string, readonly [Param, "req" | "def" | "opt" | "skip" | "skipFalse"]>;

/// The parts of a station's overview `stationPart` gives, each as the `station` topic's `overview` has it: what a page
/// showing a line of every station reads (权限's archiving, 自动决策's policy of each, the profiles' page), or a page
/// showing one part of a station that is not its own (关于's 本机 Station: its software, `updates`), not each
/// station's whole page.
export const STATION_PARTS: readonly string[] = ["archiving", "profiles", "machineLogins", "logins", "updates", "copies"];

const S = ["string", "req"] as const;

/// protocol.rs `Topic`, by its wire name.
export const TOPICS = {
  accounts: {},
  workspaces: {},
  workspace: { workspace: S },
  link: { station: S },
  overview: { station: S },
  sessions: { station: S },
  session: { station: S, key: S },
  live: { station: S, key: S },
  host: { station: S },
  memory: { station: S },
  presets: { station: S },
  // What of a station moves to another (`to`, its id; "" none chosen yet), the items of `module` open, `limit` of them
  // (move.ts: a page at a time as its list is scrolled, MOVE_SHOWN_MOST at most). `targetsOnly`: the stations alone, with
  // what moving chat `item` takes where one is named.
  stationMove: { station: S, to: ["string", "def"], module: ["string", "def"], limit: ["u32", "skip"], targetsOnly: ["bool", "skipFalse"], item: ["string", "skip"], noSize: ["bool", "skipFalse"], handoff: ["bool", "skipFalse"] },
  net: { station: S },
  way: { station: S },
  thread: { station: S, thread: ["u64", "req"] },
  letters: { station: S, thread: ["u64", "req"] },
  slackApp: { station: S, connect: S },
  jobs: { station: S },
  jobLog: { station: S, job: S, lines: ["u64", "req"] },
  machineLogins: { station: S },
  machineLogin: { station: S, id: S },
  machineLoginScreen: { station: S, id: S },
  loginSessions: { account: S },
  // (this device's own: a person going on in the one app with the account they have in the other)
  handover: {},
  // (how many of its rows go out is no part of it: its window, `chats.window`, views.ts Views `chatsWindow`)
  chats: {
    scope: S,
    mine: ["bool", "def"],
    watching: ["bool", "skipFalse"],
    hidden: ["bool", "skipFalse"],
    unread: ["bool", "skipFalse"],
    project: ["string", "skip"],
    unclassified: ["bool", "skipFalse"],
    tag: ["string", "skip"],
    groupBy: ["string", "skip"],
  },
  folders: { scope: S, cursor: ["string", "skip"], q: ["string", "skip"] },
  folder: { scope: S, id: S, cursor: ["string", "skip"] },
  projects: { scope: S, cursor: ["string", "skip"], q: ["string", "skip"] },
  project: { scope: S, name: S, cursor: ["string", "skip"] },
  tags: { scope: S, cursor: ["string", "skip"], q: ["string", "skip"] },
  // One chat's row whole (ChatItem), as the list made it before its rows were what they draw (ListedChat): what a row
  // offers only as it is pressed, held, swiped or pointed at (its menu, its swipe's question, its time), asked as that
  // begins and held while it is open (sfbase rows.mbt `whole_row`). Null where the station lists no such chat.
  chatRow: { station: S, session: S },
  // Compact watched-chat projection for native background live notifications (emitted while unseen).
  chatWatch: { station: S, session: S },
  // A list's stations, each its row (StationRow); one station's page asks that station (StationView), one part of its
  // overview `stationPart` (`part`: one of STATION_PARTS). (`stationsWhole`, the rows with the pages and the models
  // each can run, is the core's own: views/views.ts; no UI asks it.)
  stations: { scope: S },
  station: { scope: S, station: S },
  stationPart: { scope: S, station: S, part: S },
  // A list's accounts, each its row (ProfileRow); one account's pages ask that account (WorkspaceProfile): by its key,
  // or by a profile of it on a station (`station`, `id`), as a profile's page is opened.
  // (`rows`/`cursor`: a window of the list, its `total` and the place of its last row said beside; none asked, the list
  // whole. The TypeScript core says it whole whatever is asked.)
  profiles: { scope: S, rows: ["u32", "skip"], cursor: ["string", "skip"] },
  profile: { scope: S, key: ["string", "skip"], station: ["string", "skip"], id: ["string", "skip"] },
  // One account's page, bounded (ProfileDetail): by its key or a profile of it on a station, its station's head, that
  // profile, the connects using it and its account counted with a page of its members (`membersAfter`: the page after
  // that place). `profilePlaces`: a page of the workspace's stations, whether the account may be used on each.
  profileModels: { scope: S, station: S, id: S, cursor: ["string", "skip"] },
  profileDetail: { scope: S, key: ["string", "skip"], station: ["string", "skip"], id: ["string", "skip"], membersAfter: ["string", "skip"] },
  profilePlaces: { scope: S, key: ["string", "skip"], station: ["string", "skip"], id: ["string", "skip"], rows: ["u32", "skip"], cursor: ["string", "skip"] },
  // The Profile overview's pools (views/profiles-overview.ts), and what each station said of its accounts' last hours
  // (GET /profiles/pace), read while the overview shows.
  profilesOverview: { scope: S },
  // The overview's 模型缓存 over one span (`span`: h6, h24, d7; views/model-cache.ts), of the same stations' hours.
  modelCache: { scope: S, span: S },
  // A list's connects, each its row (ConnectRow); one connect's page asks that connect (ConnectView), and a
  // single-session one's page what its choice of a session lists, `connectCandidates`, while it can open that choice.
  connects: { scope: S, mine: ["bool", "def"] },
  connect: { scope: S, station: S, id: S },
  // A Hub connect's (`station` "hub") also says the runtime it is chosen for (`runtime`) and where it routes
  // (`stations`: "auto", the workspace's allowlist, or bare station ids comma-separated; none, the connect's own), so
  // a new one (`id` "") is offered what its route runs.
  connectCandidates: { scope: S, station: S, id: S, runtime: ["string", "skip"], stations: ["string", "skip"] },
  chat: { station: S, thread: ["u64", "opt"], session: ["string", "opt"], chatId: ["string", "skip"], compact: ["bool", "skipFalse"], openedSummary: ["bool", "skipFalse"] },
  history: { station: S, key: S },
  agentCard: { station: S, key: S },
  stationNet: { station: S },
  stationDiag: { station: S },
  // The workspace's Monoid Hub as a row of its own on the stations list and its page (HubView), null where it has none.
  hub: { scope: S },
  status: { workspace: ["string", "skip"] },
  notices: { workspace: ["string", "skip"] },
  connection: { station: S },
  draft: { station: S, chat: S },
  composer: { key: S },
  notify: { workspace: ["string", "skip"] },
  chatSearch: { scope: S, query: ["string", "def"], station: ["string", "skip"], exclude: ["string", "skip"], limit: ["u32", "skip"], messages: ["u32", "skip"], elsewhere: ["bool", "skipFalse"] },
  archive: { scope: S, q: ["string", "skip"], limit: ["u32", "skip"], project: ["string", "skip"], tag: ["string", "skip"], subchats: ["bool", "skipFalse"] },
  search: { scope: S, query: ["string", "def"], kind: ["string", "skip"], limit: ["u32", "skip"], offset: ["u32", "skip"], elsewhere: ["bool", "skip"], station: ["string", "skip"], archived: ["bool", "skip"], project: ["string", "skip"] },
  stationSearch: { station: S, q: S, kind: ["string", "skip"], limit: ["u32", "skip"], offset: ["u32", "skip"], archived: ["bool", "skipFalse"] },
  linkPreview: { station: S, url: S },
  filePeek: { station: S, key: S, path: S, line: ["u32", "skip"] },
  messagePeek: { station: S, thread: ["u64", "req"], seq: ["u64", "req"] },
  chatPeek: { station: S, session: S },
  newChat: { scope: S },
  /// A preset whole, the person's own or someone else's (views/presets.ts), as its page shows and edits it.
  preset: { scope: S, id: S },
  /// Others' presets of a workspace, read as it is shown (a press: views/presets.ts).
  otherPresets: { scope: S },
  /// A person's drafts of 待派发 in a workspace, as the device carries them (views/board-drafts.ts).
  boardDrafts: { scope: S },
  /// A workspace's records of `kinds` (`a,b`; the remote page's folders and bookmarks when none), as its stations keep
  /// them (cc_ws_records.pion).
  wsRecords: { workspace: S, kinds: ["string", "def"] },
  /// Saved views of a workspace: local personal views merged with team `chat_view` records by `(realm, id)`.
  chatViews: { workspace: S },
  shareIn: { scope: S, source: S, query: ["string", "def"] },
  pick: { station: S, of: S, summary: ["bool", "skipFalse"] },
  chatJobs: { station: S, thread: ["u64", "opt"], session: ["string", "opt"], compact: ["bool", "skipFalse"], summary: ["bool", "skipFalse"] },
  chatGpus: { station: S, thread: ["u64", "opt"], session: ["string", "opt"] },
  chatLetters: { station: S, thread: ["u64", "req"] },
  chatFeedback: { station: S, session: S },
  chatThings: { station: S, thread: ["u64", "req"], q: ["string", "skip"] },
  chatOutline: { station: S, thread: ["u64", "req"] },
  chatSubchats: { station: S, thread: ["u64", "opt"], session: ["string", "opt"], q: S, places: ["bool", "skipFalse"] },
  imageNear: { station: S, thread: ["u64", "opt"], session: ["string", "opt"], path: S, at: ["string", "skip"], ownMediaFirst: ["bool", "skipFalse"] },
  longJobs: { scope: S, every: ["bool", "skipFalse"], summary: ["bool", "skipFalse"] },
  stationRates: { station: S },
  usage: { scope: S, days: ["u32", "skip"], split: ["string", "skip"], only: ["object", "skip"], day: ["string", "skip"], all: ["bool", "skip"], prices: ["bool", "skip"], autoToOwner: ["bool", "skip"] },
  usageWorkload: { scope: S, days: ["u32", "skip"], day: ["string", "skip"], station: ["string", "skip"] },
  usageRecap: { scope: S, year: ["u32", "skip"] },
  agentRates: { scope: S },
  fleet: { scope: S },
  // The workspace's stations whose newer release waits for this person (views/station-updates.ts).
  stationUpdates: { scope: S },
  settings: { scope: S },
  stationResources: { station: S },
  resources: { scope: S, station: ["string", "skip"] },
  job: { station: S, id: S },
  drive: { station: S, root: S, path: ["string", "def"] },
  drivePlace: { station: S, root: S, path: S },
  prefs: {},
  doing: {},
  adbShare: {},
  adbCard: { station: S },
  rigs: { workspace: S },
  devices: { workspace: S },
  previewLoad: { station: S, port: ["u16", "req"] },
  slackTokens: { station: S, form: S },
  connectFlow: { station: S, form: S },
  agentEnvForm: { station: S, form: S },
  profileFlow: { station: S, form: S },
  changelog: { news: ["bool", "skipFalse"], part: ["string", "skip"], limit: ["u32", "skip"] },
  releases: {},
  fonts: {},
  workspaceMarks: { summary: ["bool", "skipFalse"] },
  workspaceWays: { workspace: S },
  lock: { workspace: S },
  joinable: { workspace: S },
  memberships: { station: S },
  screens: { station: S },
  terminals: { station: S },
  screenCard: { station: S, screen: S },
  terminalCard: { station: S, terminal: S },
  lockDraft: { workspace: S },
  lockLive: { workspace: S },
  lockPrompts: {},
  vaults: { workspace: S },
  passwords: { workspace: S },
  /// Where this person's AI says each monoid.link chat it is in stands, of all the workspace's stations (cc_link_rooms.pion).
  linkRooms: { workspace: S },
  /// A workspace's plugins installed on one of its stations (its id), a page of rows at a time (views/plugins.ts).
  plugins: { workspace: S, station: S, page: ["u32", "skip"] },
  /// One plugin installed on a station, whole (views/plugins.ts).
  plugin: { workspace: S, station: S, id: S },
  /// The chats a workspace's plugins are connected to, of all its stations (cc_plugin_chats.pion); one chat's alone where it names the session.
  pluginChats: { workspace: S, session: ["string", "skip"] },
  /// Dictionary-normalized chat-list plugin window (`views.chat_list` v1alpha1).
  chatListPluginData: { scope: S, query: ["object", "skip"], includeMeta: ["bool", "skipFalse"], includeTitle: ["bool", "skipFalse"], includeStations: ["bool", "skipFalse"], includePeople: ["bool", "skipFalse"], includeFolders: ["bool", "skipFalse"], maxBytes: ["u32", "skip"] },
  /// A speech-to-text session this device began on a station (`plugin.stt.start`), what it heard so far (views/plugin-stt.ts).
  sttSession: { workspace: S, station: S, id: S },
  /// The active full-duplex voice call session on this device (sensitive, memory-only).
  voiceSession: { workspace: S, id: ["string", "def"] },
  vaultItems: { workspace: S, vault: S },
  driveTransfers: { workspace: S },
  driveBrowse: { owner: S, place: S, view: S, station: S, root: S, path: ["string", "def"], write: ["bool", "skipFalse"], filter: ["string", "skip"] },
  filesTabs: { workspace: S },
  downloads: {},
  vaultUses: { workspace: S, vault: S, item: S },
  /// The grants a workspace's stations hold now, by item; one item's alone with `vault` and `item` (views/vault-grants.ts).
  vaultGrants: { workspace: S, vault: ["string", "skip"], item: ["string", "skip"] },
} as const satisfies Record<string, Spec>;
