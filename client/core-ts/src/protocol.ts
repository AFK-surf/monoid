// Messages between a UI and the core (protocol.rs, Protocol). The JSON is the Rust core's.
import type { CoreError } from "./error.ts";
import type { AnyOp } from "./collections.ts";
import type { ClientId } from "./host-of.ts";
import { isObject, toJson } from "./util.ts";
import { STATION_PARTS, TOPICS, type Param, type Spec } from "../../../shared/topics.ts";

/// One connected UI (a tab, a window).
export type { ClientId };
/// Chosen by the UI; answers and subscription values carry it back.
export type RequestId = number;

/// Original authorization context attached by a UI to write calls so delayed calls arriving at Core
/// are rejected if the account, workspace authorization, or vault lock generation changed in flight.
import type { AuthBoundary, CallAuth } from "../../client-auth.ts";
export type { AuthBoundary, CallAuth };

/// Optional connection and generation identity carried on subscription messages.
export type WireGen = {
  conn?: number;
  authGen?: number;
  vaultGen?: number;
};

/// UI → core. `bytes`: a call may carry bytes beside its JSON (a file's part going up): the web and the desktop post
/// them in the message, the native hosts hand them over as they are (never as base64 in the JSON).
export type ClientMessage =
  | { kind: "call"; id: RequestId; call: string; params: unknown; bytes?: Uint8Array; auth?: CallAuth }
  /// `from`: another of its subscriptions to the same topic with other params (a list's first rows, more of them asked
  /// now), still held: this one's first value goes as a keyed delta to what that one has (store.ts `#firstFrom`).
  /// `have`: the token (digest.ts `token`) of the value it holds of this topic, kept from an unsubscribe's `v`:
  /// where the topic's value is that one still, its first message is `{id, same: true}`, not the value again; else,
  /// where the core remembers that value for this client, `{id, delta, kept: true}`, what changed from it (store.ts
  /// `#first`); else the value whole.
  | { kind: "subscribe"; id: RequestId; subscribe: Topic; keyed?: boolean; from?: RequestId; have?: string; conn?: number; authGen?: number; vaultGen?: number }
  /// `keep`: the client keeps what it holds of the topic, to ask with it again (`have`): answered `{id, v}`, the last
  /// message for this id, what it holds by then being the value `v` is the token of (opaque: a client only says it
  /// back). The core remembers that value for the client a while (store.ts `#kept`).
  | { kind: "unsubscribe"; id: RequestId; unsubscribe: boolean; keep?: boolean }
  | { kind: "cancel"; id: RequestId; cancel: boolean };

/// core → UI, as it goes on the wire. An answer's `bytes` go as a value's do (a file read: its JSON says what it is).
export type CoreMessage =
  | { id: 0; auth: AuthBoundary }
  | ({ id: RequestId; ok: unknown; bytes?: Uint8Array } & WireGen)
  | ({ id: RequestId; error: CoreError } & WireGen)
  /// `bytes`: a call's value may carry bytes beside its JSON (a screen view's frames): the web transfers them, the
  /// native hosts hand them over as they are (never as base64 in the JSON). Chat subscriptions also carry
  /// inlinePreviews beside a value or delta: [UTF-8 byte offset, length] on the wire, strings on both sides.
  | ({ id: RequestId; value: unknown; bytes?: Uint8Array } & WireGen)
  | ({ id: RequestId; delta: AnyOp[]; bytes?: Uint8Array } & WireGen)
  /// A subscription's first value as what changed from what its `from` has now (a subscribe's `from`).
  | ({ id: RequestId; delta: AnyOp[]; bytes?: Uint8Array; from: RequestId } & WireGen)
  /// A topic with no value yet whose value waits on a station (or the cloud), not on the core reading what the device
  /// holds (store.ts `waits`): what shows it can show what is to come now, not what it holds a moment later.
  | ({ id: RequestId; waiting: true } & WireGen)
  /// A subscription asked with `have`: the topic's value is the one it holds; nothing of it is sent.
  | ({ id: RequestId; same: true } & WireGen)
  /// A subscription asked with `have`, its first message: what changed from the value of that token, which the client
  /// kept as it let go of the topic, to the topic's value now (keyed ops to a keyed subscriber, as `delta`).
  | ({ id: RequestId; delta: AnyOp[]; bytes?: Uint8Array; kept: true } & WireGen)
  /// An unsubscribe with `keep` answered, its id's last message: the token of the value the client holds of it now
  /// (null: it had none).
  | ({ id: RequestId; v: string | null } & WireGen);

/// A call's answer with bytes beside its JSON (a file read), as a handler gives it: `{id, ok: value, bytes}`.
export class Beside {
  readonly value: unknown;
  readonly bytes: Uint8Array;
  constructor(value: unknown, bytes: Uint8Array) {
    this.value = value;
    this.bytes = bytes;
  }
}

/// What a UI can subscribe to: `{ topic, …params }`, its params as protocol.rs declares them (defaults filled, absent
/// options left out). `station` is `"<workspace>/<station>"`.
export type Topic = { topic: string; [param: string]: unknown };

/// A task another station's chat ran on a station, as its usage says it (`remoteRuns`): when it began and whose session;
/// `count` how many such tasks a station that gathers them said in one (one where none is said: a station from before).
export type RemoteRun = { at: number; session: string; count?: number };

/// The topics (protocol.rs `Topic`, by its wire name) are kept once, in shared/topics.ts.
export { STATION_PARTS, TOPICS };

export type TopicName = keyof typeof TOPICS;

const LIMITS: Record<string, number> = { u64: 2 ** 64, u32: 2 ** 32 - 1, u16: 65535 };

function fits(value: unknown, kind: Param): boolean {
  switch (kind) {
    case "string":
      return typeof value === "string";
    case "bool":
      return typeof value === "boolean";
    case "object":
      return isObject(value);
    default:
      return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= LIMITS[kind]!;
  }
}

/// A topic as the UI said it, or null when it is none (the subscribe is then no message the core knows).
export function parseTopic(raw: unknown): Topic | null {
  if (!isObject(raw) || typeof raw.topic !== "string") return null;
  if (!Object.hasOwn(TOPICS, raw.topic)) return null;
  const spec: Spec = TOPICS[raw.topic as TopicName];
  const out: Topic = { topic: raw.topic };
  for (const [name, [kind, how]] of Object.entries(spec)) {
    const value = raw[name];
    const absent = value === undefined || (value === null && how !== "req");
    if (absent) {
      if (how === "req") return null;
      if (how === "def") out[name] = kind === "bool" ? false : "";
      else if (how === "opt") out[name] = null;
      else if (how === "skipFalse") continue;
      continue;
    }
    if (!fits(value, kind)) return null;
    if (how === "skipFalse" && value === false) continue;
    out[name] = value;
  }
  if (out.topic === "stationPart" && !STATION_PARTS.includes(out.part as string)) return null;
  if (out.topic === "chats" && out.groupBy !== undefined && out.groupBy !== "time" && out.groupBy !== "project") return null;
  return out;
}

/// A topic by its params: one key per topic, whatever order its params came in.
export function topicKey(topic: Topic): string {
  let k1: string | undefined;
  let k2: string | undefined;
  let k3: string | undefined;
  let n = 0;
  for (const k in topic) {
    if (!Object.prototype.hasOwnProperty.call(topic, k)) continue;
    const v = topic[k];
    if (v === undefined) continue;
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean" && v !== null) return toJson(topic);
    if (n === 0) k1 = k;
    else if (n === 1) k2 = k;
    else if (n === 2) k3 = k;
    else return toJson(topic);
    n++;
  }
  if (n === 1 && k1 === "topic") return `{"topic":${JSON.stringify(topic.topic)}}`;
  if (n === 2) {
    if ((k1 === "topic" && k2 === "station") || (k1 === "station" && k2 === "topic")) {
      return `{"station":${JSON.stringify(topic.station)},"topic":${JSON.stringify(topic.topic)}}`;
    }
    if ((k1 === "topic" && k2 === "workspace") || (k1 === "workspace" && k2 === "topic")) {
      return `{"topic":${JSON.stringify(topic.topic)},"workspace":${JSON.stringify(topic.workspace)}}`;
    }
  }
  if (
    n === 3 &&
    (k1 === "topic" || k2 === "topic" || k3 === "topic") &&
    (k1 === "station" || k2 === "station" || k3 === "station") &&
    (k1 === "key" || k2 === "key" || k3 === "key")
  ) {
    return `{"key":${JSON.stringify(topic.key)},"station":${JSON.stringify(topic.station)},"topic":${JSON.stringify(topic.topic)}}`;
  }
  return toJson(topic);
}

export function sameTopic(a: Topic, b: Topic): boolean {
  return topicKey(a) === topicKey(b);
}

const STATION_TOPICS = new Set(["link", "overview", "sessions", "host", "hostLive", "net", "way", "threads", "chatRows", "jobs", "archivedRows", "stationUsage", "stationWorkload", "stationRates", "stationResources", "session", "live", "thread", "letters", "slackApp", "jobLog", "drive", "screens", "terminals", "screenCard", "terminalCard", "machineLogins", "machineLogin", "machineLoginScreen", "stationSearch", "memory", "presets", "profilePace", "stationMove", "linkPreview", "filePeek", "messagePeek", "chatPeek"]);
const VIEWS = new Set(["chats", "chatRow", "chatWatch", "stations", "station", "stationPart", "profiles", "profile", "profileDetail", "profileModels", "profilePlaces", "connects", "connect", "connectCandidates", "chat", "history", "agentCard", "stationNet", "stationDiag", "chatSearch", "search", "archive", "chatJobs", "chatGpus", "chatLetters", "chatThings", "chatOutline", "chatSubchats", "imageNear", "longJobs", "workspaceMarks", "decisions", "usage", "usageWorkload", "agentRates", "fleet", "stationUpdates", "settings", "resources", "workspaceWays", "projects", "project", "tags", "hub"]);

/// The station a station topic belongs to; null for the account topics, the core's own and the views.
export function topicStation(topic: Topic): string | null {
  return STATION_TOPICS.has(topic.topic) ? (topic.station as string) : null;
}

export function isView(topic: Topic): boolean {
  return VIEWS.has(topic.topic);
}

/// A message from a UI, or why it is none (serde's words, as the native host answers them: `bad_message`). `bytes`:
/// those a native host handed over beside it; a page's come in it.
export function parseClientMessage(raw: unknown, bytes?: Uint8Array): ClientMessage | { invalid: string } {
  const bad = { invalid: "data did not match any variant of untagged enum ClientMessage" };
  if (!isObject(raw)) return bad;
  const id = raw.id;
  if (typeof id !== "number" || !Number.isInteger(id) || id < 0) return bad;
  if (typeof raw.call === "string") {
    const beside = bytes ?? (raw.bytes instanceof Uint8Array ? raw.bytes : undefined);
    const params = raw.params === undefined ? null : raw.params;
    const auth = parseCallAuth(raw.auth);
    const base: Extract<ClientMessage, { kind: "call" }> = { kind: "call", id, call: raw.call, params };
    if (beside !== undefined) base.bytes = beside;
    if (auth !== undefined) base.auth = auth;
    return base;
  }
  if ("subscribe" in raw) {
    const topic = parseTopic(raw.subscribe);
    // `keyed`: the UI applies keyed ops (collections.ts); the Rust core ignores it.
    if (topic) {
      const have = typeof raw.have === "string" ? { have: raw.have } : {};
      const gen: { conn?: number; authGen?: number; vaultGen?: number } = {};
      if (typeof raw.conn === "number" && Number.isInteger(raw.conn) && raw.conn >= 0) gen.conn = raw.conn;
      if (typeof raw.authGen === "number" && Number.isInteger(raw.authGen) && raw.authGen >= 0) gen.authGen = raw.authGen;
      if (typeof raw.vaultGen === "number" && Number.isInteger(raw.vaultGen) && raw.vaultGen >= 0) gen.vaultGen = raw.vaultGen;
      if (raw.keyed !== true) return { kind: "subscribe", id, subscribe: topic, ...have, ...gen };
      const from = raw.from;
      return typeof from === "number" && Number.isInteger(from) && from >= 0 && from !== id
        ? { kind: "subscribe", id, subscribe: topic, keyed: true, from, ...have, ...gen }
        : { kind: "subscribe", id, subscribe: topic, keyed: true, ...have, ...gen };
    }
  }
  if (typeof raw.unsubscribe === "boolean")
    return raw.keep === true ? { kind: "unsubscribe", id, unsubscribe: raw.unsubscribe, keep: true } : { kind: "unsubscribe", id, unsubscribe: raw.unsubscribe };
  if (typeof raw.cancel === "boolean") return { kind: "cancel", id, cancel: raw.cancel };
  return bad;
}

function parseCallAuth(raw: unknown): CallAuth | undefined {
  if (!isObject(raw)) return undefined;
  const out: CallAuth = {};
  let any = false;
  if (typeof raw.conn === "number" && Number.isInteger(raw.conn) && raw.conn >= 0) { out.conn = raw.conn; any = true; }
  if (typeof raw.account === "string" && raw.account.length > 0) { out.account = raw.account; any = true; }
  if (typeof raw.workspace === "string" && raw.workspace.length > 0) { out.workspace = raw.workspace; any = true; }
  if (typeof raw.authGen === "number" && Number.isInteger(raw.authGen) && raw.authGen >= 0) { out.authGen = raw.authGen; any = true; }
  if (typeof raw.vault === "string" && raw.vault.length > 0) { out.vault = raw.vault; any = true; }
  if (typeof raw.vaultGen === "number" && Number.isInteger(raw.vaultGen) && raw.vaultGen >= 0) { out.vaultGen = raw.vaultGen; any = true; }
  return any ? out : undefined;
}

/// The Rust core's `{topic:?}` (for the words of a shape's error).
export function topicDebug(topic: Topic): string {
  const name = topic.topic[0]!.toUpperCase() + topic.topic.slice(1);
  const params = Object.entries(topic).filter(([k]) => k !== "topic");
  if (params.length === 0) return name;
  const shown = (v: unknown) => (v === null ? "None" : typeof v === "string" ? JSON.stringify(v) : String(v));
  return `${name} { ${params.map(([k, v]) => `${k}: ${shown(v)}`).join(", ")} }`;
}
