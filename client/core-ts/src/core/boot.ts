// The boot pack: what the app's first page opens on, kept on the device by the core and said to the app as the core
// next starts, before it has read the device's databases (`protocol.ts` `CoreMessage` `{id: 0, boot}`), so the first
// page shows at once (pion/app/packages/core/src/boot.pion). A derived cache, never a record: what cannot be read, is of
// another format or shapes, older than a week, or was written for other accounts than are signed in now is not said and is written over
// (fail-open to a start without it); what the databases then say is what the app is answered, counted from it.
//
// What is kept: the values last sent of the topics the policy says (`topic-policy.ts` `boot`) that a page holds now, of
// the workspace in view (and the device's and the memberships' own), authorized, not in safe mode, each as its client
// asked it, sanitized as kept values are; at most `BOOT_ENTRY_MOST` bytes each and `BOOT_MOST` together, the first
// page's own first (`bootRank`). Written a burst at a time (`BOOT_QUIET_MS`, at most `BOOT_MOST_WAIT_MS` after its first
// change) and at once as the app goes out of sight; taken away at once as an account signs out, the workspace is let go
// of or its authorization changes.
//
// 1:1 with pion/client-core/packages/sync/src/boot_pack.pion (selection, the format, what is refused) and
// pion/client-core/packages/core_runtime/src/boot.pion (reading it as the core starts, keeping it).
import { Effect, Fiber } from "effect";
import { topicScopeOf } from "../auth-gen.ts";
import { TOPICS, type Topic } from "../protocol.ts";
import { SHAPES, TOPIC_SHAPES } from "../shapes/schema.ts";
import { evaluateTopicPolicy, sanitizeKeptValue } from "../topic-policy.ts";
import { fromUtf8, isObject, utf8 } from "../util.ts";

/// Where it is kept (host storage).
export const BOOT_KEY = "boot/v1";
/// Its format: another is not read.
export const BOOT_FORMAT = 1;
/// At most this many bytes of JSON together, and an entry at most `BOOT_ENTRY_MOST` (what a topic may send whole).
export const BOOT_MOST = 160 * 1024;
export const BOOT_ENTRY_MOST = 32 * 1024;
/// How long the start waits for it at most before reading the databases without it.
export const BOOT_READ_MOST_MS = 150;
/// A burst of changes written once it is quiet this long, and at most this long after its first change.
export const BOOT_QUIET_MS = 2000;
export const BOOT_MOST_WAIT_MS = 10_000;
/// A pack older than this is not said: what it shows is too far from what the databases hold.
export const BOOT_MOST_AGE_MS = 7 * 24 * 3600 * 1000;

export type BootEntry = { readonly topic: Readonly<Record<string, unknown>>; readonly value: unknown };
export type BootPack = {
  readonly f: number;
  readonly shapes: string;
  readonly at: number;
  readonly subs: readonly string[];
  readonly workspace: string;
  readonly owner: string;
  readonly entries: readonly BootEntry[];
};
/// Why a pack kept was not said (`core.start` `stillfail.boot_refused`).
export type BootRefused = "absent" | "corrupt" | "format" | "shapes" | "subs" | "stale" | "timeout";

/// The topics' params and the values' shapes (protocol.ts `TOPICS`, shapes/schema.ts) a pack was written under, as a
/// digest (two FNV-1a 32-bit hashes of their JSON): a pack written under others is not said, whatever build wrote it.
/// The Pion core holds the same digest, written by pion/client-core/scripts/gen-boot-pack-parity.mjs.
export function bootShapes(): string {
  if (shapesDigest === null) {
    const text = JSON.stringify({ f: BOOT_FORMAT, topics: TOPICS, shapes: SHAPES, topicShapes: TOPIC_SHAPES });
    let a = 0x811c9dc5;
    let b = 0x01000193;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193) >>> 0;
      b = Math.imul(b ^ c, 0x811c9dc5) >>> 0;
    }
    shapesDigest = a.toString(16).padStart(8, "0") + b.toString(16).padStart(8, "0");
  }
  return shapesDigest;
}
let shapesDigest: string | null = null;

/// A topic's place in the pack: the first page's own first (what `workspace_in_view` and Home's list wait for).
export function bootRank(topic: Readonly<Record<string, unknown>>): number {
  switch (topic.topic) {
    case "workspaces":
      return 0;
    case "prefs":
      return 1;
    case "chats": {
      const own = Object.keys(topic).every((k) => k === "topic" || k === "scope" || k === "mine");
      return own && topic.mine !== true ? 2 : 3;
    }
    case "changelog":
      return 4;
    case "longJobs":
      return 5;
    case "stations":
      return 6;
    case "stationUpdates":
      return 7;
    case "workspace":
      return 8;
    default:
      return 9;
  }
}

/// A string's length in UTF-8 (a lone surrogate three bytes, as TextEncoder makes it).
export function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/// Whether a topic is one the pack keeps of workspace `ws`: the policy's, and of that workspace or of none.
export function bootKeeps(topic: Topic, ws: string): boolean {
  if (!evaluateTopicPolicy(topic.topic, topic).boot) return false;
  const scope = topicScopeOf(topic);
  if (scope.kind === "workspace") return scope.workspace === ws;
  return true;
}

/// The entries of a pack, of what is held now (`raw`: the topic as its client asked it, `topic` as the core reads it,
/// `ok` its value last sent), in rank order (then in the order given), each sanitized, those over the bounds left out.
export function bootSelect(held: readonly { raw: Readonly<Record<string, unknown>>; topic: Topic; ok: unknown }[]): BootEntry[] {
  const ranked = held.map((h, i) => ({ h, i, rank: bootRank(h.raw) }));
  ranked.sort((a, b) => a.rank - b.rank || a.i - b.i);
  const out: BootEntry[] = [];
  let total = 0;
  for (const { h } of ranked) {
    const entry = { topic: h.raw, value: sanitizeKeptValue(h.topic.topic, h.ok, h.topic) };
    const bytes = utf8Length(JSON.stringify(entry));
    if (bytes > BOOT_ENTRY_MOST || total + bytes > BOOT_MOST) continue;
    total += bytes;
    out.push(entry);
  }
  return out;
}

export function bootEncode(pack: BootPack): Uint8Array {
  return utf8(JSON.stringify(pack));
}

/// What a pack kept says to a start of shapes `shapes` (bootShapes) with accounts `subs` signed in, at `now` (ms): its
/// entries, or why none.
export function bootDecode(bytes: Uint8Array | null, shapes: string, subs: readonly string[], now: number): { pack: BootPack } | { refused: BootRefused } {
  if (bytes === null) return { refused: "absent" };
  let raw: unknown;
  try {
    raw = JSON.parse(fromUtf8(bytes));
  } catch {
    return { refused: "corrupt" };
  }
  if (!isObject(raw)) return { refused: "corrupt" };
  if (raw.f !== BOOT_FORMAT) return { refused: "format" };
  if (typeof raw.shapes !== "string" || typeof raw.workspace !== "string" || typeof raw.owner !== "string" || !Array.isArray(raw.subs) || !Array.isArray(raw.entries)) {
    return { refused: "corrupt" };
  }
  if (raw.shapes !== shapes) return { refused: "shapes" };
  const said = (raw.subs as unknown[]).filter((s): s is string => typeof s === "string");
  const signedIn = [...subs].sort();
  if (said.length !== raw.subs.length || said.length !== signedIn.length || said.some((s, i) => s !== signedIn[i]) || !signedIn.includes(raw.owner)) {
    return { refused: "subs" };
  }
  if (typeof raw.at !== "number" || now - raw.at > BOOT_MOST_AGE_MS || raw.at - now > BOOT_MOST_AGE_MS) return { refused: "stale" };
  const entries: BootEntry[] = [];
  for (const e of raw.entries as unknown[]) {
    if (!isObject(e) || !isObject(e.topic) || typeof e.topic.topic !== "string" || !("value" in e)) return { refused: "corrupt" };
    // (never one the policy keeps nothing of, whoever wrote it)
    if (!evaluateTopicPolicy(e.topic.topic, e.topic as Topic).boot) continue;
    entries.push({ topic: e.topic, value: e.value });
  }
  return { pack: { f: BOOT_FORMAT, shapes: raw.shapes, at: raw.at, subs: signedIn, workspace: raw.workspace, owner: raw.owner, entries } };
}

/// What `BootKeep` reads of the core: kept apart so the rule is tested without a core.
export type BootSource = {
  readonly host: {
    storageGet(key: string): Effect.Effect<Uint8Array | null, unknown>;
    storageSet(key: string, value: Uint8Array): Effect.Effect<void, unknown>;
    storageDelete(key: string): Effect.Effect<void, unknown>;
    nowMs(): number;
  };
  readonly subs: () => readonly string[];
  /// The workspace in view and its owner, where both are known.
  readonly inView: () => { ws: string; owner: string } | null;
  /// Whether what is kept of `ws` may be kept: authorized, nothing awaiting confirmation, not in safe mode.
  readonly keepable: (ws: string) => boolean;
  /// What the pages hold now that the pack keeps of `ws` (bootKeeps), each as its client asked it.
  readonly held: (ws: string) => readonly { raw: Readonly<Record<string, unknown>>; topic: Topic; ok: unknown }[];
  /// Runs the writer's work on the core's runner.
  readonly fork: (effect: Effect.Effect<void>) => Fiber.Fiber<void, unknown>;
};

/// Reads the pack kept, at most `BOOT_READ_MOST_MS` (timer: a deadline: a start never waits longer for it).
export function readBoot(src: Pick<BootSource, "host">, subs: readonly string[]): Effect.Effect<{ pack: BootPack } | { refused: BootRefused }> {
  return Effect.map(
    Effect.timeoutOption(Effect.orElseSucceed(src.host.storageGet(BOOT_KEY), () => new Uint8Array([0])), BOOT_READ_MOST_MS),
    (got) => (got._tag === "None" ? { refused: "timeout" as const } : bootDecode(got.value, bootShapes(), subs, src.host.nowMs())),
  );
}

/// Keeps the pack as the pages' topics change: one write a burst, none while nothing it keeps changed.
export class BootKeep {
  readonly #src: BootSource;
  #wait: Fiber.Fiber<void, unknown> | null = null;
  #firstAt = 0;
  /// The values the pack kept was last written of, by reference, and its workspace (null: none written this run).
  #last: unknown[] = [];
  #written: string | null = null;
  #live = false;
  /// Counts the pack taken away: a write begun before is taken away again as it ends (`write`).
  #gen = 0;

  constructor(src: BootSource) {
    this.#src = src;
  }

  /// The core's first values have gone out (its start done): from now on what is sent may be kept.
  start(): void {
    this.#live = true;
  }

  /// A topic the pack may keep was sent anew. The workspace in view changed from the one the pack was written of: the
  /// pack is taken away at once (a start meanwhile would show the one left), and written anew as the burst ends.
  changed(): void {
    if (!this.#live) return;
    if (this.#written !== null && this.#src.inView()?.ws !== this.#written) this.#src.fork(this.forget());
    const now = this.#src.host.nowMs();
    if (this.#wait === null) this.#firstAt = now;
    else Effect.runFork(Fiber.interrupt(this.#wait));
    const due = Math.max(0, Math.min(BOOT_QUIET_MS, this.#firstAt + BOOT_MOST_WAIT_MS - now));
    // timer: burst debouncing of the boot pack's write, held to BOOT_MOST_WAIT_MS after a burst's first change
    this.#wait = this.#src.fork(Effect.andThen(Effect.sleep(due), Effect.suspend(() => this.write())));
  }

  /// The app went out of sight: what changed is written now.
  hidden(): void {
    if (this.#wait === null) return;
    Effect.runFork(Fiber.interrupt(this.#wait));
    this.#src.fork(this.write());
  }

  /// Writes the pack as the pages hold it now (nothing where none of it changed since the last written). What it wrote
  /// is noted only once it is written; a write the pack was taken away during is taken away again.
  write(): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.#wait = null;
      const view = this.#src.inView();
      if (view === null || !this.#src.keepable(view.ws)) return this.forget();
      const held = this.#src.held(view.ws);
      const values = held.map((h) => h.ok);
      if (view.ws === this.#written && values.length === this.#last.length && values.every((v, i) => v === this.#last[i])) return Effect.void;
      const entries = bootSelect(held);
      // (a page whose list has not come yet writes nothing over the pack kept: the next start would show less)
      if (!entries.some((e) => bootRank(e.topic) === 2)) return Effect.void;
      const pack: BootPack = { f: BOOT_FORMAT, shapes: bootShapes(), at: this.#src.host.nowMs(), subs: [...this.#src.subs()].sort(), workspace: view.ws, owner: view.owner, entries };
      const gen = this.#gen;
      return Effect.ignore(Effect.flatMap(this.#src.host.storageSet(BOOT_KEY, bootEncode(pack)), () => {
        if (gen !== this.#gen) return this.#src.host.storageDelete(BOOT_KEY);
        this.#last = values;
        this.#written = view.ws;
        return Effect.void;
      }));
    });
  }

  /// Takes the pack away (an account signed out, the workspace let go of or left, its authorization changed): not said
  /// again.
  forget(): Effect.Effect<void> {
    // (at once, as it is asked: a write after it is of what comes after)
    this.#gen++;
    this.#last = [];
    this.#written = null;
    if (this.#wait !== null) {
      Effect.runFork(Fiber.interrupt(this.#wait));
      this.#wait = null;
    }
    return Effect.ignore(this.#src.host.storageDelete(BOOT_KEY));
  }
}
