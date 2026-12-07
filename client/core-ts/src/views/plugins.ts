// A workspace's plugins on one of its stations: the `plugins { workspace, station, page? }` and `plugin { workspace,
// station, id }` topics (SENSITIVE) and the `plugin.*` calls, 1:1 with the Pion core's `cc_plugins.pion`.
//
// What a station has is read whole (`GET /plugins`, its member door: pion/station-host host_sessions `plugins_door.pion`)
// only while a page shows it: as one is shown, as the station's stream opens while it is, and after each change made
// here. Nothing else reads it, and no event tells of it. What each read said is kept in memory under the `authGen` of
// its workspace it was read in, and shown only while that stands (plugins-view.ts makes the values of it).
//
// A change is a whole registry made here (plugin-registry.ts) and taken by the station only at `expectedEpoch + 1` (or,
// signed again, at `expectedEpoch`): the registry is read afresh, and where its epoch is not the one the page showed
// the call is refused (`plugin_stale`) and never made again over the newer one. In safe mode only an owner's own
// trusted device changes it (`ownerSignerHere`, what the station takes a head signature from), the person asked first
// (`askPerson`); after they answered, the account, the workspace's `authGen`, the lock's head and the registry are all
// looked at again, and anything moved stops the call before anything is signed. The signature is the lock's signing key
// over `registryHeadPayload` alone: nothing else can be signed through here. A quarantine is this station's alone:
// lifting it changes no epoch and signs nothing (`POST /plugins/clear-quarantine`, an owner or admin).
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import { handlers } from "../core/execute.ts";
import type { Owner } from "../core/routing.ts";
import { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { Signer } from "../lock.ts";
import { type PluginRegistry, canonicalJson, registryHeadPayload, signedHead, unsigned, withEnabled, without } from "../plugin-registry.ts";
import { type PluginsRead, type PluginsViewer, pluginValue, pluginsValue, readOf } from "../plugins-view.ts";
import type { Topic } from "../protocol.ts";
import { StationAddr } from "../station/addr.ts";
import { get } from "../util.ts";
import { askPerson, held, ownerSignerHere, signsAs } from "./lock.ts";
import { type PluginCall, missing } from "../plugin-parse.ts";

/// What a station said last (`read` null: an answer that was no registry), in the `authGen` it was read in.
type Held = { read: PluginsRead | null; gen: number };

type State = {
  held: Map<string, Held>;
  /// The reads under way, and those asked while one was (one after it).
  reading: Set<string>;
  again: Set<string>;
  /// Moved on by each change made here: a read begun before it is older than what the change made.
  turn: Map<string, number>;
};

const states = new WeakMap<Inner, State>();
const stateOf = (inner: Inner): State => {
  let s = states.get(inner);
  if (s === undefined) states.set(inner, (s = { held: new Map(), reading: new Set(), again: new Set(), turn: new Map() }));
  return s;
};

const authGen = (inner: Inner, ws: string): number => inner.store.authGen.workspaceAuthGen(ws);
const isPluginTopic = (topic: Topic): boolean => topic.topic === "plugins" || topic.topic === "plugin";
const addressOf = (topic: Topic): string | null => {
  const ws = topic.workspace;
  const st = topic.station;
  return typeof ws === "string" && typeof st === "string" && ws !== "" && st !== "" && !st.includes("/") ? `${ws}/${st}` : null;
};
const tell = (inner: Inner, address: string): void =>
  inner.store.invalidateAll((topic) => isPluginTopic(topic) && addressOf(topic) === address);

/// A station's plugins read whole: one read at a time, one asked meanwhile after it; an answer is taken only while the
/// workspace's `authGen` and the station's turn are what they were as it was asked.
function read(inner: Inner, address: string): void {
  const s = stateOf(inner);
  if (s.reading.has(address)) {
    s.again.add(address);
    return;
  }
  let at: StationAddr;
  try {
    at = StationAddr.parse(address);
  } catch {
    return;
  }
  const gen = authGen(inner, at.workspace);
  const turn = s.turn.get(address) ?? 0;
  s.reading.add(address);
  const took = (answer: unknown) =>
    Effect.sync(() => {
      if (authGen(inner, at.workspace) !== gen || (s.turn.get(address) ?? 0) !== turn) return;
      s.held.set(address, { read: readOf(answer, at.workspace), gen });
      tell(inner, address);
    });
  inner.runner.fork(
    Effect.ensuring(
      Effect.ignore(Effect.flatMap(inner.stations.requests.call(at, "GET", "/plugins", null, { quiet: true }), took)),
      Effect.sync(() => {
        s.reading.delete(address);
        if (s.again.delete(address)) read(inner, address);
      }),
    ),
  );
}

/// What this device may do with workspace `ws`'s plugins.
export function viewerOf(inner: Inner, ws: string): PluginsViewer & { manages: boolean } {
  const locked = signsAs(inner, ws).locked;
  const role = get(inner.data.shared({ topic: "workspace", workspace: ws }), "role");
  const manages = role === "owner" || role === "admin";
  const canSign = locked && ownerSignerHere(inner, ws) !== null;
  return { locked, canSign, canWrite: locked ? canSign : manages, manages };
}

function owner(inner: Inner): Owner {
  const shown = (topic: Topic) => {
    const address = addressOf(topic);
    if (address !== null && inner.stations.reachable(address)) read(inner, address);
  };
  return {
    owns: isPluginTopic,
    start: shown,
    resume: shown,
    compute: (topic) => {
      const address = addressOf(topic);
      if (address === null) return { err: missing("station") };
      const ws = String(topic.workspace);
      const h = stateOf(inner).held.get(address);
      if (h === undefined || h.gen !== authGen(inner, ws)) return undefined;
      if (h.read === null) return { err: unreadable() };
      const viewer = viewerOf(inner, ws);
      const v = { locked: viewer.locked, canWrite: viewer.canWrite, canSign: viewer.canSign };
      const station = String(topic.station);
      if (topic.topic === "plugins") return { ok: pluginsValue(station, h.read, v, typeof topic.page === "number" ? topic.page : 0) };
      return { ok: pluginValue(station, h.read, v, String(topic.id)) };
    },
  };
}

// ---- the calls ----

/// What a call reads and does, as `install` gives it of the core (tests give their own).
export type PluginsEnv = {
  /// The account `ws` is signed in as here; its `authGen`; the head of its lock held here.
  sub(ws: string): string | null;
  gen(ws: string): number;
  head(ws: string): string | null;
  viewer(ws: string): PluginsViewer & { manages: boolean };
  /// The owner this device signs for in `ws` now (`ownerSignerHere`).
  owner(ws: string): { sub: string; key: string } | null;
  /// A request to the station.
  call(at: StationAddr, method: string, path: string, body: unknown): Effect.Effect<unknown, CoreError>;
  /// The person asked (`askPerson`).
  ask(reason: string): Effect.Effect<void, CoreError>;
  /// The lock's signing key of this device: its id and how it signs bytes.
  signer(): Effect.Effect<{ id: string; signBytes(bytes: Uint8Array): string } | null, CoreError>;
  /// What the station has is to be read again (a change was made).
  changed(address: string): void;
};

const stale = () => new CoreError("plugin_stale", t("core-misc.plugin.stale"), 409);
const notSigner = () => new CoreError("plugin_not_signer", t("core-misc.plugin.notSigner"), 403);
const notManager = () => new CoreError("plugin_forbidden", t("core-misc.plugin.notManager"), 403);
const unreadable = () => new CoreError("plugins_unreadable", t("core-misc.plugin.unreadable"));
const refusedAs = (e: CoreError): CoreError => (e.status === 409 ? stale() : e);

/// The registry as the station has it now, read afresh for a change.
function fresh(env: PluginsEnv, at: StationAddr): Effect.Effect<PluginsRead, CoreError> {
  return Effect.flatMap(env.call(at, "GET", "/plugins", null), (answer) => {
    const r = readOf(answer, at.workspace);
    return r === null ? Effect.fail(unreadable()) : Effect.succeed(r);
  });
}

/// The change `c` makes of `reg`; why not where it makes none.
function changed(c: Exclude<PluginCall, { kind: "clearQuarantine" }>, reg: PluginRegistry): PluginRegistry | CoreError {
  if (c.kind === "resignHead") return unsigned(reg);
  const out = c.kind === "setEnabled" ? withEnabled(reg, c.id, c.enabled) : without(reg, c.id);
  if (out !== null) return out;
  return reg.entries.some((e) => e.id === c.id) ? stale() : new CoreError("plugin_not_found", t("core-misc.plugin.notFound"), 404);
}

/// A `plugin.*` call run: `{ epoch }` of the registry the station took, `{ id }` of a quarantine lifted.
export function runPlugin(env: PluginsEnv, c: PluginCall): Effect.Effect<unknown, CoreError> {
  return Effect.gen(function* () {
    const ws = c.workspace;
    const address = `${ws}/${c.station}`;
    let at: StationAddr;
    try {
      at = StationAddr.parse(address);
    } catch {
      return yield* Effect.fail(missing("station"));
    }
    const sub = env.sub(ws);
    const gen = env.gen(ws);
    const head = env.head(ws);
    // (what the call was asked under: the account, the workspace's authGen and its lock's head, unmoved)
    const standing = Effect.suspend(() =>
      sub === null || env.sub(ws) !== sub || env.gen(ws) !== gen || env.head(ws) !== head ? Effect.fail(new CoreError("auth_stale", t("core-misc.auth.stale"))) : Effect.void
    );
    yield* standing;
    const viewer = env.viewer(ws);
    if (c.kind === "clearQuarantine") {
      if (!viewer.manages) return yield* Effect.fail(notManager());
      yield* Effect.mapError(env.call(at, "POST", "/plugins/clear-quarantine", { workspace: ws, id: c.id }), refusedAs);
      env.changed(address);
      return { id: c.id };
    }
    if (!viewer.canWrite) return yield* Effect.fail(viewer.locked ? notSigner() : notManager());
    if (c.kind === "resignHead" && !viewer.locked) return yield* Effect.fail(new CoreError("plugin_not_locked", t("core-misc.plugin.notLocked")));
    const first = yield* fresh(env, at);
    yield* standing;
    // (the page showed another epoch: what it asked is never made again over the newer one)
    if (first.registry.epoch !== c.expectedEpoch) return yield* Effect.fail(stale());
    const made = changed(c, first.registry);
    if (made instanceof CoreError) return yield* Effect.fail(made);
    let registry = made;
    if (viewer.locked) {
      yield* env.ask(c.kind === "resignHead" ? t("core-misc.plugin.reason.resign") : t("core-misc.plugin.reason.change", { name: c.id }));
      // (everything looked at again once they answered: anything moved signs nothing)
      yield* standing;
      const by = env.owner(ws);
      if (!env.viewer(ws).locked || by === null) return yield* Effect.fail(notSigner());
      const again = yield* fresh(env, at);
      yield* standing;
      if (canonicalJson(again.registry) !== canonicalJson(first.registry)) return yield* Effect.fail(stale());
      const signer = yield* env.signer();
      yield* standing;
      if (signer === null || signer.id !== by.key || env.owner(ws)?.key !== signer.id) return yield* Effect.fail(notSigner());
      registry = signedHead(made, signer.id, by.sub, signer.signBytes(registryHeadPayload(made)));
    }
    yield* standing;
    yield* Effect.mapError(env.call(at, "POST", "/plugins/install", { registry: canonicalJson(registry), blobs: {}, expectedEpoch: c.expectedEpoch }), refusedAs);
    env.changed(address);
    return { epoch: registry.epoch };
  });
}

function envOf(inner: Inner): PluginsEnv {
  return {
    sub: (ws) => inner.workspaces.owner(ws),
    gen: (ws) => authGen(inner, ws),
    head: (ws) => held(inner, ws)?.head?.hash ?? null,
    viewer: (ws) => viewerOf(inner, ws),
    owner: (ws) => ownerSignerHere(inner, ws),
    call: (at, method, path, body) => inner.stations.requests.call(at, method, path, body),
    ask: (reason) => askPerson(inner, reason, "plugin_refused"),
    signer: () => Signer.load(inner.host),
    changed: (address) => {
      const s = stateOf(inner);
      s.turn.set(address, (s.turn.get(address) ?? 0) + 1);
      read(inner, address);
    },
  };
}

export function install(inner: Inner): void {
  const env = envOf(inner);
  handlers.plugin = (_core, call) => runPlugin(env, (call as { kind: "plugin"; call: PluginCall }).call);
  inner.stations.also.push({
    // (a stream opening while a page shows the station's plugins: what changed while it was away is read)
    read: (address) =>
      Effect.sync(() => {
        if (inner.store.liveTopics().some((topic) => isPluginTopic(topic) && addressOf(topic) === address && inner.store.inUse(topic))) read(inner, address);
      }),
    event: () => {},
  });
  inner.router.owners.push(owner(inner));
}
