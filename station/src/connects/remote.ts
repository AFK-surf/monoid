// A connect is its workspace's: a chat of it may run on any station of the workspace. The connect itself (its link to
// its platform, its config.json entry and tokens) runs on one station, the one it was added on or moved to by hand
// (`connect.take`), and nowhere else: while that station is off, so is the connect. That station
// - takes every event of its platform, and hands one to the station a chat of its thread runs on (`connect.event`): a
//   thread it handed on before (the threads table, `connect_threads`), or a new conversation, which starts on the station
//   the connect's `station` names (absent: this one);
// - does for the chats of other stations what their surface asks (`connect.call`): posts and cards, the status lines,
//   files both ways, names, the platform's API.
// A connect is known across the workspace by its id on the station it was added on (its origin) and that station:
// there as its id, on every other station as `<id>@<origin>` (localOf), wherever it runs since. A station a chat of it runs
// on and that does not run it has it as a connect of its hub's (as config.json's are, `connects()`) whose surface is a
// RemoteSurface asking the station it runs on, and whose people and channels go into its own names books; one it was
// moved to has it in config.json under that same id. So a chat's session, and the thread it is in, keep the connect's
// id as the connect moves. A Comma connect's Tasks run where the connect is (its protocol keeps them in its station's
// store), but those Comma asks to run on another station (comma/relayed.ts, on its own requests), as does a
// single-session connect's one session.
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { type Bytes, bytesOf, withBytes } from "../mesh/bus.ts";
import { fileBytes, oneBytes, writeBytes } from "../mesh/files.ts";
import { HUB_PEER } from "../mesh/hub-protocol.ts";
import { PrivateFile } from "../ops/files.ts";
import { log } from "../ops/log.ts";
import type { ChatEvent, ChatMessage, ChatSurface, InboundFile, Member, Person, Place, ThreadRef } from "../sessions/chat.ts";
import { type AutoBind, type Connect, type ConnectKind, type ConnectMode, TIERS, autoBindOf } from "../sessions/config.ts";
import { type Attachment, type ThreadLinks, pickThreadLinks } from "../store/rows.ts";
import type { CardEnd } from "./card-ends.ts";
import type { BotIdentity } from "./connections.ts";
import { FeishuFile } from "./feishu-file.ts";
import { REMOTE_FILE, channelKey, personKey } from "./keys.ts";
import type { NameBook } from "./names.ts";

export { HUB_PEER };

type Json = any;

/// What a station asks of the station a connect runs on: an event of its platform for a chat here; a call of a chat's
/// surface there; a connect moved here.
export const EVENT = "connect.event";
export const CALL = "connect.call";
export const TAKE = "connect.take";
/// A connect moved: the station it runs on now, told to the workspace's others.
export const MOVED = "connect.moved";
/// Whether the station asked holds a connect (its entry in its config.json): asked by one that moved it there and did not
/// hear it was taken (workspace.ts `settleMoving`).
export const HOLDS = "connect.holds";
/// One thread of a connect's: its chat runs on another station from now on, or on the connect's own again (a chat
/// handed over, replica/handover.ts), told to the station the connect runs on.
export const ROUTE = "connect.route";
/// The bots of the connects a station runs, told to the workspace's other stations as they change (sessions/hub.ts
/// `stationNotice`).
export const BOTS = "connect.bots";
/// The connects a station runs, as another of the workspace asks before one is added (one connect, one station).
export const LIST = "connect.list";
/// Claims of the workspace's connect directory (connects/directory.ts) a station made or took: told to the others.
export const CLAIM = "connect.claim";
/// The workspace's connect directory exchanged both ways (the asker's in the request, the other's in the answer): as a
/// station starts before it connects its connects, and as it hears from one it did not tell its latest.
export const DIRECTORY = "connect.directory";
/// The threads of a connect whose chats run on the station asked, as a station that took the connect over asks them.
export const THREADS_OWNED = "connect.threadsOwned";

/// The kinds whose chats run on other stations: Slack's and Feishu's. A Comma connect's Tasks stay where it is.
export const ROUTED: readonly ConnectKind[] = ["slack", "feishu"];

/// A connect as the workspace knows it: its id where it was added, and that station.
export type Known = { id: string; origin: string };

/// The connect's id on station `here`.
export const localOf = (c: Known, here: string) => (c.origin === here ? c.id : `${c.id}@${c.origin}`);
/// The connect an id of station `here` names (one of its own adding has no `@`: connect ids are slugs).
export function knownOf(id: string, here: string): Known {
  const at = id.lastIndexOf("@");
  return at > 0 && at < id.length - 1 ? { id: id.slice(0, at), origin: id.slice(at + 1) } : { id, origin: here };
}
/// The connect a request names.
export const knownIn = (v: Json): Known | null => (typeof v?.id === "string" && v.id !== "" && typeof v?.origin === "string" && v.origin !== "" ? { id: v.id, origin: v.origin } : null);

/// A connect as the station it runs on describes it to one a chat of it runs on: what its hub reads of it (config.json's
/// entry, its tokens left out), and what its surface says without being asked (its bot, its platform, how it mentions
/// and links).
export type Described = {
  kind: ConnectKind;
  /// The still.fail workspace its chats are of.
  workspace: string;
  mode: ConnectMode;
  requireMention: boolean;
  botNameSaid?: string;
  bind: { runtime: string; model?: string; effort?: string; auto?: AutoBind };
  botUserId: string;
  botId?: string;
  botName: string;
  identity: BotIdentity | null;
  platform: string | null;
  /// The platform's workspace (Slack's team), as its surface says (`workspace()`).
  team: string | null;
  cards: boolean;
  loginCards: boolean;
  /// How a person is mentioned: what goes before their id and after it.
  mention: [string, string];
  /// How a new session's link is said, `\u0001` its address and `\u0002` its label; null: it is not said.
  link: string | null;
  /// The surface's calls it has, of those it may not (ChatSurface's optional ones).
  has: string[];
  /// Its `begin` takes a first message's files and card, and the station it runs on routes the thread it begins to the
  /// asking station (`connect.call`'s `begin`); absent from a station from before.
  beginPost?: true;
};

/// The optional calls of a surface a remote one has only where the connect's has them (the hub tells by their absence).
const OPTIONAL = ["cardEnded", "download", "userName", "working", "standsAt", "api", "userEmail", "userOf", "channelName", "places", "peopleIn", "begin", "edit", "history", "findNoticeInHistory"] as const;
/// What a station a chat runs on may call of a connect's surface here: those, and the names of people and channels.
const CALLS = new Set<string>(["post", "person", "channel", ...OPTIONAL]);

function remoteAutoBind(auto: AutoBind): AutoBind {
  const tiers = {} as AutoBind["tiers"];
  for (const tier of TIERS) {
    const t = auto.tiers[tier];
    tiers[tier] = {
      runtime: t.runtime,
      ...(t.model !== undefined ? { model: t.model } : {}),
      ...(t.effort !== undefined ? { effort: t.effort } : {}),
    };
  }
  return { decisionModel: auto.decisionModel, tiers };
}

/// `surface` of `connect` (config.json's entry, as the hub reads it), as it is described to another station.
export function describe(connect: Connect, workspace: string, surface: ChatSurface): Described {
  const mention = surface.mention?.("\u0001") ?? "<@\u0001>";
  const at = mention.indexOf("\u0001");
  const botId = surface.botId?.() ?? "";
  return {
    kind: connect.kind,
    workspace,
    mode: connect.mode,
    requireMention: connect.requireMention,
    ...(connect.slack.botName ? { botNameSaid: connect.slack.botName } : {}),
    bind: {
      runtime: connect.bind.runtime,
      ...(connect.bind.model ? { model: connect.bind.model } : {}),
      ...(connect.bind.effort ? { effort: connect.bind.effort } : {}),
      ...(connect.bind.auto !== undefined ? { auto: remoteAutoBind(connect.bind.auto) } : {}),
    },
    botUserId: surface.botUserId(),
    ...(botId !== "" ? { botId } : {}),
    botName: surface.botName?.() ?? "",
    identity: surface.identity?.() ?? null,
    platform: surface.platform?.() ?? null,
    team: surface.workspace(),
    cards: surface.cards === true,
    loginCards: surface.loginCards === true,
    mention: at < 0 ? ["<@", ">"] : [mention.slice(0, at), mention.slice(at + 1)],
    link: surface.sessionLink ? surface.sessionLink("\u0001", "\u0002") : "<\u0001|\u0002>",
    has: [
      ...OPTIONAL.filter((name) => typeof (surface as any)[name] === "function"),
      ...(typeof surface.findNoticeInHistory === "function" ? ["findNoticeInHistoryV2"] : []),
    ],
    ...(typeof surface.begin === "function" ? { beginPost: true as const } : {}),
  };
}

/// A described connect as the hub of a station its chats run on reads it (sessions/config.ts `Connect`): no profile of its
/// own (its station's are not this one's), its runtime and model as there.
export function connectOf(id: string, d: Described): Connect {
  const parsedAuto = autoBindOf(d.bind.auto).auto;
  return {
    id,
    kind: d.kind,
    enabled: true,
    mode: d.mode,
    requireMention: d.requireMention,
    slack: { botName: d.botNameSaid },
    bind: {
      runtime: d.bind.runtime as Connect["bind"]["runtime"],
      model: d.bind.model,
      effort: d.bind.effort,
      ...(parsedAuto !== undefined ? { auto: remoteAutoBind(parsedAuto) } : {}),
    },
    workspace: d.workspace,
    remote: true,
  };
}

/// Asks the station a connect runs on: a call of its surface and its arguments, with bytes after it (a file it is to
/// post), answered with what the call gave (and bytes: a file it fetched).
export type Ask = (station: string, request: Json) => Promise<Json>;

/// The bytes after an answer, all of them, at most `limit`.
async function bytesIn(bytes: Bytes, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of bytes) {
    size += chunk.length;
    if (size > limit) throw new Error("that station's answer is too long");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/// A file a chat posts or fetches through another station: at most this.
const FILE_MAX = 1024 * 1024 * 1024;
/// Bounded per-surface cache for remote person/channel metadata lookups.
const REMOTE_NAME_CACHE_CAP = 2000;

function cachePut<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key) && map.size >= REMOTE_NAME_CACHE_CAP) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

/// A connect of another station as the hub here uses it: each call asks that station (`connect.call`), what it said of
/// the connect answers the rest. Its names go into this station's names book of its kind.
export class RemoteSurface implements ChatSurface {
  /// Its id here, the connect it is, and the station it runs on.
  readonly id: string;
  readonly known: Known;
  readonly station: string;
  private d: Described;
  private readonly ask: Ask;
  private readonly names: NameBook | null;
  /// This station's id: where a thread `begin` started is routed to on a station from before.
  private readonly here: () => string;
  /// The files of the answers `api` gave, as that station read them.
  private readonly files = new WeakMap<object, InboundFile[]>();
  private readonly userNames = new Map<string, string>();
  private readonly userEmails = new Map<string, string>();
  private readonly userByEmail = new Map<string, string>();
  private readonly channelNames = new Map<string, string>();

  constructor(id: string, known: Known, station: string, described: Described, ask: Ask, names: NameBook | null, here: () => string = () => "") {
    this.id = id;
    this.here = here;
    this.known = known;
    this.station = station;
    this.d = described;
    this.ask = ask;
    this.names = names;
    // The hub tells a call the connect does not have by its absence.
    for (const name of OPTIONAL) if (!described.has.includes(name)) Object.defineProperty(this, name, { value: undefined });
  }

  get described(): Described {
    return this.d;
  }

  private call(op: string, args: Json[], bytes?: Bytes): Promise<Json> {
    const request = { method: CALL, workspace: this.d.workspace, connect: this.known, op, args };
    return this.ask(this.station, bytes ? withBytes(request, bytes) : request).then((got) => got?.result ?? null);
  }

  /// A call no one waits on: said in the log when it did not go.
  private told(op: string, args: Json[]) {
    void this.call(op, args).catch((error) => log.warn("connects", "a call to the connect's station did not go", { connect: this.id, op, error: (error as Error).message }));
  }

  botUserId(): string {
    return this.d.botUserId;
  }
  botId(): string {
    return this.d.botId || this.d.identity?.botId || "";
  }
  botName(): string {
    return this.d.botName;
  }
  identity(): BotIdentity | null {
    return this.d.identity;
  }
  platform(): string {
    return this.d.platform ?? this.d.kind;
  }
  mention(user: string): string {
    // (a Telegram mention says the person twice: `[<name>](tg://user?id=<id>)`, so `\u0001` may stand in the suffix too)
    return `${this.d.mention[0]}${user}${this.d.mention[1].replaceAll("\u0001", user)}`;
  }
  workspace(): string | null {
    return this.d.team;
  }
  get cards(): boolean {
    return this.d.cards;
  }
  get loginCards(): boolean {
    return this.d.loginCards;
  }
  sessionLink(url: string, label: string): string | null {
    return this.d.link === null ? null : this.d.link.replace("\u0001", url).replace("\u0002", label);
  }

  /// Each file sent to the connect's station as the bytes after a call of its own: the files as that station keeps them.
  protected async uploadFiles(files: Attachment[], _channel: string, _threadTs?: string): Promise<unknown[]> {
    const there: Attachment[] = [];
    for (const file of files) {
      const size = (await stat(file.path)).size;
      const kept = await this.call("upload", [{ name: file.name, size }], fileBytes(file.path, 0, size));
      if (typeof kept?.path !== "string") throw new Error("the connect's station did not keep the file");
      there.push({ ...file, path: kept.path });
    }
    return there;
  }

  /// Its files go first, and the post names them as that station keeps them.
  async post(thread: ThreadRef, message: string, files: Attachment[], card?: Json | null): Promise<string> {
    return (await this.postWithMeta(thread, message, files, card)).ts;
  }

  async postWithMeta(thread: ThreadRef, message: string, files: Attachment[], card?: Json | null): Promise<{ ts: string; links?: ThreadLinks }> {
    const there = await this.uploadFiles(files, thread.channel, thread.threadTs);
    const raw = await this.ask(this.station, { method: CALL, workspace: this.d.workspace, connect: this.known, op: "post", args: [thread, message, there, card ?? null] });
    const links = pickThreadLinks(raw?.links);
    return { ts: String(raw?.result ?? ""), ...(links !== null ? { links } : {}) };
  }

  async cardEnded(thread: ThreadRef, ts: string, text: string, card: Json, end: CardEnd): Promise<void> {
    await this.call("cardEnded", [thread, ts, text, card, end]);
  }

  async download(file: InboundFile): Promise<Uint8Array> {
    const got = await this.ask(this.station, { method: CALL, workspace: this.d.workspace, connect: this.known, op: "download", args: [file], whole: true });
    const bytes = bytesOf(got);
    if (bytes === null) throw new Error("the connect's station answered without the file");
    return bytesIn(bytes, FILE_MAX);
  }

  answerFiles(answer: Json): InboundFile[] {
    return answer !== null && typeof answer === "object" ? (this.files.get(answer) ?? []) : [];
  }

  /// A non-JSON answer (a Feishu message's image or file) comes as bytes beside its content type and disposition.
  async api(method: string, params: Record<string, Json>): Promise<Json> {
    const raw = await this.ask(this.station, { method: CALL, workspace: this.d.workspace, connect: this.known, op: "api", args: [method, params], whole: true });
    const got = raw?.result ?? null;
    const bytes = bytesOf(raw);
    const file = got?.feishuFile;
    if (bytes !== null && file !== null && typeof file === "object") {
      return new FeishuFile(
        await bytesIn(bytes, FILE_MAX),
        typeof file.contentType === "string" ? file.contentType : "application/octet-stream",
        typeof file.disposition === "string" ? file.disposition : "",
      );
    }
    const answer = got?.answer ?? null;
    if (answer !== null && typeof answer === "object" && Array.isArray(got?.files)) this.files.set(answer, got.files);
    return answer;
  }

  async userName(user: string): Promise<string | null> {
    const cached = this.userNames.get(user);
    if (cached !== undefined) return cached;
    const bookName = this.names?.cachedPerson(personKey(this.place(), user))?.name ?? "";
    if (bookName !== "") {
      cachePut(this.userNames, user, bookName);
      return bookName;
    }
    try {
      const got = await this.call("userName", [user]);
      if (typeof got === "string" && got !== "") {
        cachePut(this.userNames, user, got);
        return got;
      }
      return null;
    } catch (error) {
      log.warn("connects", "a call to the connect's station did not go", { connect: this.id, op: "userName", error: (error as Error).message });
      return null;
    }
  }
  async userEmail(user: string): Promise<string | null> {
    const cached = this.userEmails.get(user);
    if (cached !== undefined) return cached;
    const bookEmail = this.names?.cachedPerson(personKey(this.place(), user))?.email ?? "";
    if (bookEmail !== "") {
      cachePut(this.userEmails, user, bookEmail);
      return bookEmail;
    }
    try {
      const got = await this.call("userEmail", [user]);
      if (typeof got === "string" && got !== "") {
        cachePut(this.userEmails, user, got);
        return got;
      }
      return null;
    } catch (error) {
      log.warn("connects", "a call to the connect's station did not go", { connect: this.id, op: "userEmail", error: (error as Error).message });
      return null;
    }
  }
  async userOf(email: string): Promise<string | null> {
    const key = email.trim().toLowerCase();
    if (key === "") return null;
    const cached = this.userByEmail.get(key);
    if (cached !== undefined) return cached;
    try {
      const got = await this.call("userOf", [email]);
      if (typeof got === "string" && got !== "") {
        cachePut(this.userByEmail, key, got);
        return got;
      }
      return null;
    } catch (error) {
      log.warn("connects", "a call to the connect's station did not go", { connect: this.id, op: "userOf", error: (error as Error).message });
      return null;
    }
  }
  async channelName(channel: string): Promise<string | null> {
    const cached = this.channelNames.get(channel);
    if (cached !== undefined) return cached;
    const bookChannel = this.names?.cachedChannel(channelKey(this.place(), channel));
    if (typeof bookChannel === "string" && bookChannel !== "") {
      cachePut(this.channelNames, channel, bookChannel);
      return bookChannel;
    }
    try {
      const got = await this.call("channelName", [channel]);
      if (typeof got === "string" && got !== "") {
        cachePut(this.channelNames, channel, got);
        return got;
      }
      return null;
    } catch (error) {
      log.warn("connects", "a call to the connect's station did not go", { connect: this.id, op: "channelName", error: (error as Error).message });
      return null;
    }
  }
  places(): Promise<Place[]> {
    return this.call("places", []);
  }
  peopleIn(channel: string): Promise<Member[]> {
    return this.call("peopleIn", [channel]);
  }
  /// As a post's, its files go first. A station from before takes neither files nor a card here (it would drop them) and
  /// does not route the thread begun: words alone go, and the thread is routed here by `connect.route`.
  async begin(channel: string, message: string, title = "", files: Attachment[] = [], card?: Json | null): Promise<{ thread: ThreadRef; ts: string; joined?: boolean; links?: ThreadLinks }> {
    const before = this.d.beginPost !== true;
    if (before && (files.length > 0 || (card !== undefined && card !== null))) {
      throw new Error("the station that runs this connect needs an update before chat_post can attach files or a card to a new conversation's first message");
    }
    const there = await this.uploadFiles(files, channel);
    const begun = await this.call("begin", [channel, message, title, there, card ?? null]);
    const thread = begun?.thread;
    if (before && ROUTED.includes(this.d.kind) && this.d.mode !== "single-session" && typeof thread?.channel === "string" && typeof thread?.threadTs === "string" && this.here() !== "") {
      await this.ask(this.station, { method: ROUTE, workspace: this.d.workspace, connect: this.known, channel: thread.channel, threadTs: thread.threadTs, station: this.here() });
    }
    if (begun && typeof begun === "object" && !Array.isArray(begun)) {
      const links = pickThreadLinks(begun.links);
      const { links: _raw, ...rest } = begun as Record<string, unknown>;
      return { ...(rest as { thread: ThreadRef; ts: string; joined?: boolean }), ...(links !== null ? { links } : {}) };
    }
    return begun;
  }
  edit(thread: ThreadRef, ts: string, message: string): Promise<boolean> {
    return this.call("edit", [thread, ts, message]);
  }
  history(thread: ThreadRef, before: string, limit: number): Promise<ChatMessage[]> {
    return this.call("history", [thread, before, limit]);
  }
  findNoticeInHistory(
    thread: ThreadRef,
    opts: { proposalId?: string; marker?: string; sinceSec: number; cursor: string | null; maxPages: number },
  ): Promise<{ ts: string | null; cursor: string | null; done: boolean }> {
    return this.call("findNoticeInHistory", [thread, opts]);
  }
  supportsFindNoticeV2(): boolean {
    return this.d.has.includes("findNoticeInHistoryV2");
  }
  working(thread: ThreadRef, messageTs: string | null, status: string, page?: string | null): void {
    this.told("working", [thread, messageTs, status, page ?? null]);
  }
  standsAt(thread: ThreadRef, stands: { kind: "done" | "need" | "left"; words: string | null } | null): void {
    this.told("standsAt", [thread, stands]);
  }

  /// Where its names are kept: a Slack workspace's team (two connects of one share them), else the connect itself.
  private place(): string {
    return this.d.kind === "slack" && this.d.team ? this.d.team : this.id;
  }

  knownPerson(user: string): Person | null {
    if (this.names === null) return null;
    return this.names.person(personKey(this.place(), user), () => this.call("person", [user]), (known) => known.picture === undefined);
  }

  knownChannel(channel: string): string | null {
    if (this.names === null) return null;
    return this.names.channel(channelKey(this.place(), channel), () => this.call("channel", [channel]));
  }
}

/// How a station answers another's call of one of its connects' surfaces (`surface`: the connect's, null when it does not
/// run here). Files a remote chat posts are kept in `uploads` until they are posted (or for the process's life at most);
/// none is kept there before `cleared` (what a process before left there taken away).
export function answerCall(surface: (connect: Known, workspace: string | undefined) => ChatSurface | undefined | Promise<ChatSurface | undefined>, uploads: string, cleared: Promise<void> = Promise.resolve()) {
  const downloadFlights = new Map<string, Promise<Uint8Array>>();
  return async (_peer: string, request: Json, workspace?: string): Promise<Json> => {
    const op = typeof request?.op === "string" ? request.op : "";
    const known = knownIn(request?.connect);
    const chat = known === null ? undefined : await surface(known, workspace);
    if (chat === undefined) throw new Error("that connect does not run on this station");
    const args: Json[] = Array.isArray(request?.args) ? request.args : [];
    if (op === "upload") {
      const bytes = bytesOf(request);
      const name = basename(String(args[0]?.name ?? "file")) || "file";
      if (bytes === null) throw new Error("no file came");
      const dir = join(uploads, randomUUID());
      await cleared;
      await mkdir(dir, { recursive: true });
      const path = join(dir, name);
      const file = await open(path, "w");
      try {
        await writeBytes(file, bytes, 0, FILE_MAX);
      } finally {
        await file.close();
      }
      return { result: { path } };
    }
    if (!CALLS.has(op)) throw new Error("no such call");
    if (op === "post" || op === "begin") {
      const files = op === "post" ? args[2] : args[3];
      const kept = (Array.isArray(files) ? files : []) as Attachment[];
      // Only what came for it, from where uploads keeps it.
      for (const f of kept) if (!f.path.startsWith(uploads + "/") && !f.path.startsWith(uploads + "\\")) throw new Error("that file did not come here");
      try {
        if (op === "post") {
          if (chat.postWithMeta) {
            const out = await chat.postWithMeta(args[0], String(args[1]), kept, args[3]);
            return { result: out.ts, ...(out.links ? { links: out.links } : {}) };
          }
          return { result: await chat.post(args[0], String(args[1]), kept, args[3]) };
        }
        if (typeof chat.begin !== "function") throw new Error("that connect has no such call");
        return { result: await chat.begin(String(args[0]), String(args[1]), typeof args[2] === "string" ? args[2] : "", kept, args[4] ?? null) };
      } finally {
        await Promise.all(kept.map((f) => rm(join(f.path, ".."), { recursive: true, force: true }).catch(() => {})));
      }
    }
    if (op === "download") {
      const file = args[0] as InboundFile;
      if (file?.url?.startsWith("secret:") === true) {
        const bytes = await chat.download!(file);
        return withBytes({ size: bytes.length }, oneBytes(Buffer.from(bytes)));
      }
      const flightKey = `${workspace ?? ""}\0${known!.origin}\0${known!.id}\0${String(file?.id ?? "")}\0${String(file?.url ?? "")}`;
      let pending = downloadFlights.get(flightKey);
      if (pending === undefined) {
        pending = Promise.resolve().then(() => chat.download!(file));
        downloadFlights.set(flightKey, pending);
        const cleanup = () => {
          if (downloadFlights.get(flightKey) === pending) downloadFlights.delete(flightKey);
        };
        void pending.then(cleanup, cleanup);
      }
      const bytes = await pending;
      return withBytes({ size: bytes.length }, oneBytes(Buffer.from(bytes)));
    }
    if (op === "api") {
      const answer = await chat.api!(String(args[0]), args[1] ?? {});
      if (answer instanceof FeishuFile) {
        return withBytes({ result: { feishuFile: { contentType: answer.contentType, disposition: answer.disposition } } }, oneBytes(Buffer.from(answer.bytes)));
      }
      return { result: { answer, files: chat.answerFiles?.(answer) ?? [] } };
    }
    if (op === "person") {
      const user = String(args[0]);
      const known = chat.knownPerson?.(user) ?? null;
      if (known !== null) return { result: known };
      const name = (await chat.userName?.(user)) ?? null;
      if (name === null) return { result: null };
      return { result: { name, email: (await chat.userEmail?.(user).catch(() => null)) ?? "" } };
    }
    if (op === "channel") return { result: (await chat.channelName?.(String(args[0]))) ?? null };
    const f = (chat as any)[op];
    if (typeof f !== "function") throw new Error("that connect has no such call");
    return { result: (await f.apply(chat, args)) ?? null };
  };
}

/// The connects of other stations a chat here runs on, as the station each runs on described it last, and which station
/// that is (<data>/remote-connects.json, kept so that a chat of one has its surface as the station starts, before the next
/// event comes): by their ids here.
export type GhostHooks = {
  repoint?: (ghost: string, to: string | null, ws: string) => boolean;
  localEntry?: (id: string) => { workspace: string; kind: string; team?: string; botUserId?: string } | undefined;
  hubIdOf?: (localId: string) => string;
};

export class RemoteConnects {
  private readonly surfaceFor?: (id: string, known: Known, remote: Remote, names: NameBook | null) => RemoteSurface | undefined;
  private readonly file: PrivateFile;
  private readonly known = new Map<string, Remote>();
  private readonly surfaces = new Map<string, RemoteSurface>();
  private readonly ask: Ask;
  private readonly names: (kind: ConnectKind) => NameBook | null;
  private readonly here: () => string;
  /// What was learned before the file was read: not taken from it.
  private readonly told = new Set<string>();
  private loaded = false;
  private readonly loading: Promise<void>;
  #ghostHooks: GhostHooks = {};
  #migrations: Promise<void> = Promise.resolve();
  #pendingMigrations = 0;
  #hubWrites: Promise<void> = Promise.resolve();
  #pendingHubWrites = 0;

  /// Wires unified double-`@` residue migration hooks so every route update path
  /// (`MOVED`, `take`, `takeOver`, directory replay) fails closed without a `repoint` callback.
  setGhostHooks(hooks: GhostHooks): void {
    this.#ghostHooks = hooks;
  }

  constructor(data: string, here: () => string, ask: Ask, names: (kind: ConnectKind) => NameBook | null,
    surfaceFor?: (id: string, known: Known, remote: Remote, names: NameBook | null) => RemoteSurface | undefined) {
    this.file = new PrivateFile(join(data, REMOTE_FILE));
    this.here = here;
    this.ask = ask;
    this.names = names;
    this.surfaceFor = surfaceFor;
    this.loading = this.load(data);
  }

  private async load(data: string): Promise<void> {
    const kept = await readRemote(data);
    for (const [id, r] of Object.entries(kept)) if (!this.told.has(id)) this.known.set(id, r);
    this.loaded = true;
    // (what changed meanwhile, written now with what was kept)
    if (this.told.size > 0) this.save();
    this.told.clear();
  }

  /// Once what the file kept is known (the station waits for it before it serves: workspace.ts).
  ready(): Promise<void> {
    return this.loading;
  }

  /// Once what was changed is written down (or failed).
  writing(): boolean {
    return !this.loaded || this.#pendingMigrations > 0 || this.#pendingHubWrites > 0 || this.file.writing();
  }

  async written(): Promise<void> {
    await this.loading;
    while (true) {
      const m = this.#migrations;
      const h = this.#hubWrites;
      await m;
      await h;
      await this.file.written();
      if (
        this.#migrations === m
        && this.#pendingMigrations === 0
        && this.#hubWrites === h
        && this.#pendingHubWrites === 0
        && !this.file.writing()
      ) break;
    }
  }

  #enqueueMigration(work: () => Promise<void>): void {
    this.#pendingMigrations += 1;
    const next = this.#migrations
      .then(work)
      .catch((error) => log.warn("connects", "double-@ residue migration failed", { error: (error as Error).message }))
      .finally(() => {
        this.#pendingMigrations -= 1;
      });
    this.#migrations = next;
  }

  #persistNow(): Promise<void> {
    return this.file.write(JSON.stringify(Object.fromEntries(this.known)) + "\n");
  }

  #ghostTargetCompatible(ghost: Remote, gws: string, to: string): boolean {
    const normKind = (k: string) => (k === "lark" ? "feishu" : k);
    const remoteTarget = this.known.get(to);
    const target = remoteTarget !== undefined
      ? {
          workspace: remoteTarget.described.workspace,
          kind: remoteTarget.described.kind,
          team: describedTeam(remoteTarget.described),
          botUserId: describedBotUser(remoteTarget.described),
          routable: remoteTarget.station !== "" && (remoteTarget.station !== HUB_PEER || (typeof remoteTarget.connectId === "string" && remoteTarget.connectId.trim() !== "")),
        }
      : (() => {
          const local = this.#ghostHooks.localEntry?.(to);
          return local === undefined
            ? null
            : {
                workspace: local.workspace,
                kind: local.kind,
                team: local.team ?? "",
                botUserId: local.botUserId ?? "",
                routable: true,
              };
        })();
    if (target === null || !target.routable) return false;
    if (gws !== "" && target.workspace !== gws) return false;
    if (gws === "" && target.workspace !== "") return false;
    const gKind = normKind(ghost.described.kind);
    const tKind = normKind(target.kind);
    if (gKind === "" || tKind === "" || gKind !== tKind) return false;
    const gTeam = describedTeam(ghost.described);
    if (gTeam !== "" && target.team !== "" && gTeam !== target.team) return false;
    const gBot = describedBotUser(ghost.described);
    if (gBot !== "" && target.botUserId !== "" && gBot !== target.botUserId) return false;
    return true;
  }

  async #repointAndDeleteGhosts(
    ghosts: Array<[string, Remote]>,
    target: string | null,
    workspace?: string,
    expectedTarget?: { present: boolean; ref: Remote | undefined },
  ): Promise<void> {
    const repoint = this.#ghostHooks.repoint;
    if (repoint === undefined) return;
    if (expectedTarget !== undefined && target !== null) {
      if (expectedTarget.present) {
        if (this.known.get(target) !== expectedTarget.ref) return;
      } else if (this.known.has(target)) {
        return;
      }
    }
    const cleared: Array<[string, Remote]> = [];
    for (const [key, r] of ghosts) {
      if (this.known.get(key) !== r) continue;
      const gws = r.described.workspace !== "" ? r.described.workspace : (workspace ?? "");
      const effTo = target !== null && this.#ghostTargetCompatible(r, gws, target) ? target : null;
      if (repoint(key, effTo, gws)) cleared.push([key, r]);
    }
    if (cleared.length === 0) return;
    for (const [key, r] of cleared) {
      if (this.known.get(key) === r) {
        this.known.delete(key);
        this.surfaces.delete(key);
      }
    }
    try {
      await this.#persistNow();
    } catch (error) {
      log.warn("connects", "pruned double-@ ghosts were not persisted yet", { error: (error as Error).message });
    }
  }

  /// What the connect's station (`station`) said of it now: kept, and its surface made again when that changed.
  learn(id: string, station: string, described: Described, connectId?: string) {
    const had = this.known.get(id);
    const next: Remote = { station, described, ...(connectId === undefined ? {} : { connectId }) };
    if (had !== undefined && JSON.stringify(had) === JSON.stringify(next)) return;
    this.known.set(id, next);
    this.surfaces.delete(id);
    this.save(id);
  }

  #enqueueHubWrite(work: () => Promise<void>): Promise<void> {
    this.#pendingHubWrites += 1;
    const write = this.#hubWrites.then(async () => {
      try {
        await work();
      } finally {
        this.#pendingHubWrites -= 1;
      }
    });
    this.#hubWrites = write.catch(() => {});
    return write;
  }

  learnHub(id: string, workspace: string, described: Described, connectId: string): Promise<void> {
    return this.#enqueueHubWrite(() => this.#learnHub(id, workspace, described, connectId));
  }

  async #learnHub(id: string, workspace: string, described: Described, connectId: string): Promise<void> {
    await this.loading;
    const existing = this.known.get(id);
    if (existing !== undefined && existing.described.workspace !== workspace) throw new Error("This connector is already named by another workspace");
    const next = { station: "hub", described, connectId };
    if (JSON.stringify(existing) === JSON.stringify(next)) return;
    this.known.set(id, next);
    this.surfaces.delete(id);
    try {
      await this.#persistNow();
    } catch (error) {
      if (this.known.get(id) === next) {
        if (existing === undefined) this.known.delete(id);
        else this.known.set(id, existing);
        this.surfaces.delete(id);
      }
      throw error;
    }
  }

  hubConnectId(id: string, workspace: string): string | null {
    const record = this.known.get(id);
    return record?.station === "hub" && record.described.workspace === workspace ? record.connectId ?? null : null;
  }

  hubAlias(workspace: string, connectId: string): string | null {
    for (const [id, record] of this.known) {
      if (record.station === HUB_PEER && record.described.workspace === workspace && record.connectId === connectId) return id;
    }
    return null;
  }

  /// Resolves a Hub connector's local ID on this station: returns an existing Hub alias if present, otherwise adopts a
  /// unique matching legacy remote entry in the same workspace (covering offline peers, already-migrated connectors
  /// whose `connect.moved` notification did not reach this station, or mixed-version `{ station: "hub" }` entries that
  /// predate `hubConnectId`).
  async resolveHubAlias(
    workspace: string,
    connectId: string,
    described: Described,
    hubIdOf: (localId: string) => string,
    hasLocal?: (localId: string) => boolean,
    hasThread?: (localId: string) => boolean,
  ): Promise<string | null> {
    await this.loading;
    const existing = this.hubAlias(workspace, connectId);
    if (existing !== null) return existing;
    const here = this.here();
    const tier1: string[] = [];
    const tier2: string[] = [];
    for (const [id, record] of this.known) {
      if (record.station === HUB_PEER && typeof record.connectId === "string" && record.connectId !== "") continue;
      if (record.described.workspace !== workspace || record.described.kind !== described.kind) continue;
      if (hasLocal?.(id) === true) continue;
      if (!hubDescribedCompatible(record.described, described)) continue;
      const known = knownOf(id, here);
      const originQualified = known.origin !== "" && !known.origin.startsWith("hub.") ? `${known.id}@${known.origin}` : "";
      if (originQualified !== "" && hubIdOf(originQualified) === connectId) {
        tier1.push(id);
      } else if (known.id === connectId && (hubDescribedSameBot(record.described, described) || hasThread?.(id) === true)) {
        tier2.push(id);
      }
    }
    if (tier1.length === 1) return tier1[0]!;
    if (tier1.length > 1) return null;
    return tier2.length === 1 ? tier2[0]! : null;
  }

  forgetHub(id: string): Promise<void> {
    return this.#enqueueHubWrite(() => this.#forgetHub(id));
  }

  async #forgetHub(id: string): Promise<void> {
    await this.loading;
    const had = this.known.get(id);
    if (had?.station !== HUB_PEER) return;
    this.known.delete(id);
    this.surfaces.delete(id);
    try {
      await this.#persistNow();
    } catch (error) {
      if (!this.known.has(id)) {
        this.known.set(id, had);
        this.surfaces.delete(id);
      }
      throw error;
    }
  }

  /// The connect runs on `station` now (moved there); none of this station's any more when that is this one.
  /// When `station === "hub"`, records `hubConnectId` so subsequent Hub events reuse `id` instead of spawning duplicates.
  /// `opts.keepHub` keeps an existing Hub alias intact during directory replay while allowing explicit move reverts.
  /// Whenever a migration queue is active or double-`@` residue exists, the entire route decision and migration run
  /// FIFO on `#migrations` so consecutive moves always converge to the latest valid target.
  moved(
    id: string,
    station: string,
    hubConnectId?: string,
    workspace?: string,
    opts?: { keepHub?: boolean; kind?: string; team?: string | null },
  ) {
    // (one the file may keep: once it is read)
    if (!this.loaded) return void this.loading.then(() => this.moved(id, station, hubConnectId, workspace, opts));
    const hasGhosts = id.includes("@") && this.#doubleAtGhosts(id, workspace).length > 0;
    if (this.#pendingMigrations > 0 || hasGhosts) {
      this.#enqueueMigration(() => this.#applyMove(id, station, hubConnectId, workspace, opts));
      return;
    }
    const had = this.known.get(id);
    if (had === undefined) return;
    if (this.#applyMoveToKnown(id, had, station, hubConnectId, workspace, opts).changed) this.save();
  }

  #applyMoveToKnown(
    id: string,
    had: Remote,
    station: string,
    hubConnectId: string | undefined,
    workspace: string | undefined,
    opts: { keepHub?: boolean; kind?: string; team?: string | null } | undefined,
  ): { changed: boolean; target: string | null; effWs: string; written: Remote | undefined } {
    const effWs = workspace !== undefined && workspace !== "" ? workspace : had.described.workspace;
    if (workspace !== undefined && workspace !== "" && had.described.workspace !== "" && had.described.workspace !== workspace) {
      return { changed: false, target: null, effWs, written: had };
    }
    if (typeof opts?.kind === "string" && opts.kind.trim() !== "" && normKind(had.described.kind) !== normKind(opts.kind.trim())) {
      return { changed: false, target: null, effWs, written: had };
    }
    let changed = false;
    let target: string | null = id;
    if (station === this.here()) {
      this.known.delete(id);
      changed = true;
    } else if (station === HUB_PEER) {
      if (typeof hubConnectId !== "string" || hubConnectId.trim() === "") return { changed: false, target: null, effWs, written: had };
      const existing = this.hubAlias(had.described.workspace, hubConnectId);
      if (existing !== null && existing !== id) {
        // Keep the single-@ peer entry intact while directing double-@ residue cleanup to the confirmed Hub alias.
        target = existing;
      } else if (had.station !== HUB_PEER || had.connectId !== hubConnectId) {
        this.known.set(id, { station: HUB_PEER, described: had.described, connectId: hubConnectId });
        changed = true;
      }
    } else if (had.station !== station && (opts?.keepHub !== true || had.station !== HUB_PEER)) {
      this.known.set(id, { station, described: had.described });
      changed = true;
    }
    if (changed) this.surfaces.delete(id);
    return { changed, target, effWs, written: this.known.get(id) };
  }

  async #applyMove(
    id: string,
    station: string,
    hubConnectId: string | undefined,
    workspace: string | undefined,
    opts: { keepHub?: boolean; kind?: string; team?: string | null } | undefined,
  ): Promise<void> {
    const had = this.known.get(id);
    const allGhosts = id.includes("@") ? this.#doubleAtGhosts(id, workspace) : [];
    const ghosts = filterGhostsByClaim(allGhosts, opts);
    if (had !== undefined) {
      const { changed, target, effWs, written } = this.#applyMoveToKnown(id, had, station, hubConnectId, workspace, opts);
      if (target === null) return;
      const expectedTarget = { present: this.known.has(target), ref: this.known.get(target) };
      if (changed || (ghosts.length > 0 && expectedTarget.present)) {
        try {
          await this.#persistNow();
        } catch (error) {
          if (changed && this.known.get(id) === written) {
            this.known.set(id, had);
            this.surfaces.delete(id);
          }
          log.warn("connects", "updated connect could not be persisted; keeping double-@ residue", { connect: id, error: (error as Error).message });
          return;
        }
      }
      if (ghosts.length > 0) await this.#repointAndDeleteGhosts(ghosts, target, effWs, expectedTarget);
      return;
    }
    if (ghosts.length === 0) return;
    let effWs = workspace !== undefined && workspace !== "" ? workspace : "";
    let target: string | null = null;
    let promoted: Remote | null = null;
    if (station === this.here()) {
      target = id;
    } else if (station === HUB_PEER) {
      if (typeof hubConnectId !== "string" || hubConnectId.trim() === "") return;
      const ghostDesc = consensusGhostDesc(ghosts);
      if (ghostDesc === null) {
        log.warn("connects", "refusing to promote conflicting double-@ residue", { connect: id, station });
        return;
      }
      if (effWs === "") effWs = ghostDesc.workspace;
      const existing = this.hubAlias(ghostDesc.workspace, hubConnectId);
      if (existing === null) {
        promoted = { station: HUB_PEER, described: ghostDesc, connectId: hubConnectId };
        target = id;
      } else {
        target = existing;
      }
    } else {
      const ghostDesc = consensusGhostDesc(ghosts);
      if (ghostDesc === null) {
        log.warn("connects", "refusing to promote conflicting double-@ residue", { connect: id, station });
        return;
      }
      if (effWs === "") effWs = ghostDesc.workspace;
      promoted = { station, described: ghostDesc };
      target = id;
    }
    if (effWs === "") effWs = ghosts[0]![1].described.workspace;
    // Step 1: persist coexistence of canonical target and ghosts before touching SQLite.
    const expectedTarget =
      promoted !== null
        ? { present: true, ref: promoted }
        : target !== null
          ? { present: this.known.has(target), ref: this.known.get(target) }
          : undefined;
    if (promoted !== null) {
      this.known.set(id, promoted);
      this.surfaces.delete(id);
      try {
        await this.#persistNow();
      } catch (error) {
        if (this.known.get(id) === promoted) {
          this.known.delete(id);
          this.surfaces.delete(id);
        }
        log.warn("connects", "promoted connect could not be persisted; keeping double-@ residue", { connect: id, error: (error as Error).message });
        return;
      }
    } else if (target !== null && expectedTarget?.present === true) {
      try {
        await this.#persistNow();
      } catch (error) {
        log.warn("connects", "target connect could not be persisted; keeping double-@ residue", { connect: target, error: (error as Error).message });
        return;
      }
    }
    // Steps 2 & 3: validate compatibility, repoint references, then delete cleared ghosts and persist.
    await this.#repointAndDeleteGhosts(ghosts, target, effWs, expectedTarget);
  }

  /// Prunes same-workspace double-`@` residue (`id@peer...`) once the directory confirms removal.
  /// Single-`@` records are intentionally kept so late Hub events can still adopt them via `resolveHubAlias`.
  pruneRemoved(
    id: string,
    workspace?: string,
    opts?: { hasLocal?: boolean; kind?: string; team?: string | null },
  ): void {
    if (!this.loaded) return void this.loading.then(() => this.pruneRemoved(id, workspace, opts));
    if (!id.includes("@")) return;
    if (this.#pendingMigrations === 0 && this.#doubleAtGhosts(id, workspace).length === 0) return;
    this.#enqueueMigration(async () => {
      const ghosts = filterGhostsByClaim(this.#doubleAtGhosts(id, workspace), opts);
      if (ghosts.length === 0) return;
      const effWs = workspace !== undefined && workspace !== "" ? workspace : ghosts[0]![1].described.workspace;
      let to: string | null = null;
      if (this.known.has(id)) to = id;
      else if (opts?.hasLocal === true || this.#ghostHooks.localEntry?.(id) !== undefined) to = id;
      else if (effWs !== "" && this.#ghostHooks.hubIdOf !== undefined) {
        to = this.hubAlias(effWs, this.#ghostHooks.hubIdOf(id));
      }
      const expectedTo = to === null ? undefined : { present: this.known.has(to), ref: this.known.get(to) };
      if (to !== null && expectedTo?.present === true) {
        try {
          await this.#persistNow();
        } catch (error) {
          log.warn("connects", "canonical connect could not be persisted; keeping double-@ residue", { connect: to, error: (error as Error).message });
          return;
        }
      }
      await this.#repointAndDeleteGhosts(ghosts, to, effWs, expectedTo);
    });
  }

  #doubleAtGhosts(id: string, workspace?: string): Array<[string, Remote]> {
    const prefix = `${id}@`;
    const out: Array<[string, Remote]> = [];
    for (const [key, r] of this.known) {
      if (r.station === "" || r.station === HUB_PEER) continue;
      if (!key.startsWith(prefix)) continue;
      if (workspace !== undefined && workspace !== "" && r.described.workspace !== "" && r.described.workspace !== workspace) continue;
      out.push([key, r]);
    }
    return out;
  }

  /// Its surface: a connect of another station a chat here ran on (none for any other id).
  surface(id: string): RemoteSurface | undefined {
    const had = this.surfaces.get(id);
    if (had !== undefined) return had;
    const r = this.known.get(id);
    if (r === undefined) return undefined;
    const known = r.connectId === undefined ? knownOf(id, this.here()) : { id: r.connectId, origin: "hub" };
    const names = this.names(r.described.kind);
    const made = this.surfaceFor?.(id, known, r, names) ?? new RemoteSurface(id, known, r.station, r.described, this.ask, names, this.here);
    this.surfaces.set(id, made);
    return made;
  }

  /// Remote connect records keyed by local id, for workspace Slack bot matching.
  records(): [string, Remote][] {
    return [...this.known];
  }

  /// As the hub reads them, with config.json's.
  connects(): Connect[] {
    return [...this.known].map(([id, r]) => connectOf(id, r.described));
  }

  /// Written off the station's thread; before the file was read, once it is (what it kept not lost).
  private save(id?: string) {
    if (!this.loaded) {
      if (id !== undefined) this.told.add(id);
      return;
    }
    this.file.write(JSON.stringify(Object.fromEntries(this.known)) + "\n").catch((error) => log.warn("connects", "the connects of other stations were not written", { error: (error as Error).message }));
  }
}

/// A connect of another station, as remote-connects.json keeps it: where it runs, what that station said of it.
export type Remote = { station: string; described: Described; connectId?: string };

const normKind = (k: string): string => (k === "lark" ? "feishu" : k);

function filterGhostsByClaim(
  ghosts: Array<[string, Remote]>,
  opts?: { kind?: string; team?: string | null },
): Array<[string, Remote]> {
  const wantKind = typeof opts?.kind === "string" ? normKind(opts.kind.trim()) : "";
  const wantTeam = typeof opts?.team === "string" ? opts.team.trim() : "";
  return ghosts.filter(([, r]) => {
    if (wantKind !== "" && normKind(r.described.kind) !== wantKind) return false;
    const gt = describedTeam(r.described);
    if (wantTeam !== "" && gt !== "" && gt !== wantTeam) return false;
    return true;
  });
}

function consensusGhostDesc(ghosts: Array<[string, Remote]>): Described | null {
  if (ghosts.length === 0) return null;
  let best = ghosts[0]![1].described;
  let bestWs = best.workspace;
  const baseKind = normKind(best.kind);
  let bestTeam = describedTeam(best);
  let bestBot = describedBotUser(best);
  for (let i = 1; i < ghosts.length; i++) {
    const d = ghosts[i]![1].described;
    const dKind = normKind(d.kind);
    if (baseKind !== "" && dKind !== "" && dKind !== baseKind) return null;
    if (bestWs !== "" && d.workspace !== "" && d.workspace !== bestWs) return null;
    const dt = describedTeam(d);
    if (bestTeam !== "" && dt !== "" && dt !== bestTeam) return null;
    const db = describedBotUser(d);
    if (bestBot !== "" && db !== "" && db !== bestBot) return null;
    if (bestWs === "" && d.workspace !== "") bestWs = d.workspace;
    if (bestTeam === "" && dt !== "") bestTeam = dt;
    if (bestBot === "" && db !== "") bestBot = db;
    if (describedTeam(best) === "" && dt !== "") best = d;
    else if (describedBotUser(best) === "" && db !== "") best = d;
  }
  if (bestWs !== best.workspace || (bestTeam !== "" && describedTeam(best) === "") || (bestBot !== "" && describedBotUser(best) === "")) {
    return {
      ...best,
      workspace: bestWs,
      ...(bestTeam !== "" ? { team: bestTeam } : {}),
      ...(bestBot !== "" ? { botUserId: bestBot } : {}),
    };
  }
  return best;
}

export function describedTeam(d: Described): string {
  const top = typeof d.team === "string" ? d.team.trim() : "";
  if (top !== "") return top;
  const inner = typeof d.identity?.teamId === "string" ? d.identity.teamId.trim() : "";
  return inner;
}

export function describedBotUser(d: Described): string {
  const top = typeof d.botUserId === "string" ? d.botUserId.trim() : "";
  if (top !== "") return top;
  const inner = typeof d.identity?.botUserId === "string" ? d.identity.botUserId.trim() : "";
  return inner;
}

function hubDescribedCompatible(had: Described, next: Described): boolean {
  const hadTeam = describedTeam(had);
  const nextTeam = describedTeam(next);
  if (hadTeam !== "" && nextTeam !== "" && hadTeam !== nextTeam) return false;
  const hadBot = describedBotUser(had);
  const nextBot = describedBotUser(next);
  if (hadBot !== "" && nextBot !== "" && hadBot !== nextBot) return false;
  return true;
}

function hubDescribedSameBot(had: Described, next: Described): boolean {
  const hadBot = describedBotUser(had);
  const nextBot = describedBotUser(next);
  if (hadBot === "" || nextBot === "" || hadBot !== nextBot) return false;
  if (next.kind === "slack") {
    const hadTeam = describedTeam(had);
    const nextTeam = describedTeam(next);
    return hadTeam !== "" && nextTeam !== "" && hadTeam === nextTeam;
  }
  const hadTeam = describedTeam(had);
  const nextTeam = describedTeam(next);
  return hadTeam === "" || nextTeam === "" || hadTeam === nextTeam;
}


/// The connects of other stations kept in `data`, by remote id; none when the file is not there or does not read.
export async function readRemote(data: string): Promise<Record<string, Remote>> {
  try {
    const raw = JSON.parse(await readFile(join(data, REMOTE_FILE), "utf8"));
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([, r]: [string, any]) => typeof r?.station === "string" && typeof r?.described?.kind === "string")) as Record<string, Remote>;
  } catch {
    return {};
  }
}

/// The thread an event is of.
export const threadOfEvent = (event: ChatEvent): ThreadRef => (event.type === "message" || event.type === "ownNotice" ? { channel: event.message.channel, threadTs: event.message.threadTs } : { channel: event.channel, threadTs: event.threadTs });
