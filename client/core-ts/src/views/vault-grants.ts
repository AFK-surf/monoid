// The grants a workspace's stations hold now (授权管理): read of each station (GET /vault/grants) as the topic is first
// shown, as a station says its grants changed (`vault-grants-changed`, nothing in it) and as its stream comes back;
// never on a timer. Only in memory (never a secret: the station sends none; `vaultGrants` is sensitive, never kept): a
// station not reached, or whose read failed, is said offline (`offlineStations`), never taken as holding none; one from
// before them (404) holds none to say. The same rows serve the page of current grants (grouped by key) and an item's page
// (`vault`, `item`), worded here once: how long each lasts and by which rule, the ends it may be given now
// (`amendOptions`, never longer than its item allows), and whether this device signs a change (`canSign`). Taking one
// back or changing its end is the vault's calls' (views/vault.ts `revokeGrant`, `amendGrant`).
import { Effect } from "effect";
import type { Inner } from "../core.ts";
import type { Owner } from "../core/routing.ts";
import type { CoreError } from "../error.ts";
import { t } from "../i18n.ts";
import { stamp } from "../present.ts";
import type { Topic } from "../protocol.ts";
import { Marks } from "../reactive.ts";
import { StationAddr } from "../station/addr.ts";
import type { Value } from "../store.ts";
import { Priority } from "../sync/scheduler.ts";
import { arr as arrU, get, isObject } from "../util.ts";
import { howText } from "../vault-words.ts";
import { ofAddress } from "../workspace.ts";

// deno-lint-ignore no-explicit-any
type J = any;
const arr = (v: unknown): J[] => arrU(v) ?? [];

type Scope = "once" | "hour" | "chat";
const SCOPES: Scope[] = ["once", "hour", "chat"];
/// The longest a grant of its scope lasts (station/src/vault/keeper.ts LASTS), seconds.
const LASTS: Record<Scope, number> = { once: 3600, hour: 3600, chat: 30 * 86400 };
/// The ends a grant may be given, shortest first: each as long as it says, the last until its chat is archived (its 30 days).
/// How near its end a grant's end is said in amber: a quarter of an hour.
const ENDS_SOON = 900;

const ENDS: { id: string; seconds: number }[] = [
  { id: "m15", seconds: 900 },
  { id: "h1", seconds: 3600 },
  { id: "d1", seconds: 86400 },
  { id: "chat", seconds: LASTS.chat },
];

/// What a station said of its grants: the rows, or that it could not be read (`offline`).
type Read = { grants: J[] } | { offline: true };

const ask = (inner: Inner, address: string, method: string, path: string, body: unknown = null) =>
  inner.stations.requests.call(inner.stations.link(address)?.addr ?? StationAddr.parse(address), method, path, body, { quiet: true });

/// Whether `address` may be asked now: its link up and reached.
export const grantsReached = (inner: Inner, address: string): boolean => inner.stations.link(address) !== undefined && inner.stations.reachable(address);

/// The stations of `ws` as its view lists them (a rig holds no grants of the workspace's people).
export function grantStationsOf(inner: Inner, ws: string): { id: string; name: string; address: string }[] {
  return arr(get(inner.data.shared({ topic: "workspace", workspace: ws }), "stations")).flatMap((s: J) =>
    typeof get(s, "id") === "string" && get(s, "mode") !== "tasks" && get(s, "mode") !== "rig"
      ? [{ id: s.id as string, name: typeof s.name === "string" ? s.name : "", address: `${ws}/${s.id}` }]
      : [],
  );
}

/// A duration in words (15 分钟, 1 小时, 1 天, 30 天).
export function spanText(seconds: number): string {
  if (seconds % 86400 === 0) return t("core-views.vault.grants.days", { n: String(seconds / 86400) });
  if (seconds % 3600 === 0) return t("core-views.vault.grants.hours", { n: String(seconds / 3600) });
  return t("core-views.vault.grants.minutes", { n: String(Math.max(1, Math.round(seconds / 60))) });
}

/// How long a grant lasts and by what rule, in a line: 仅一次; 空闲 1 小时后到期; 固定 15 分钟; 直到对话归档.
export function ruleText(scope: string, timeout: { kind?: unknown; seconds?: unknown } | undefined): string {
  if (scope === "once") return t("core-views.vault.lasts.once");
  const seconds = typeof timeout?.seconds === "number" ? timeout.seconds : 0;
  if (seconds <= 0 || seconds >= LASTS.chat) return t("core-views.vault.lasts.chat");
  return t(timeout?.kind === "idle" ? "core-views.vault.grants.idle" : "core-views.vault.grants.fixed", { span: spanText(seconds) });
}

const allows = (lasts: unknown, scope: Scope): boolean => SCOPES.indexOf(scope) <= SCOPES.indexOf(SCOPES.includes(lasts as Scope) ? (lasts as Scope) : "chat");

/// The ends grant `g` may be given now, as its item allows (`maxLasts`) and, one taken from a grant for all its owner's
/// chats, never past that approval's end (`mineEnd`); the station's shared one for the chat only, with a timeout. Each
/// keeps the grant's own rule (idle stays idle).
export function amendOptionsOf(g: J, nowS: number): J[] {
  if (g.canAmend !== true || g.scope === "once") return [];
  const kind = g.timeout?.kind === "idle" ? "idle" : "fixed";
  const out: J[] = [];
  for (const end of ENDS) {
    const scope: Scope = g.isPool === true || end.seconds > LASTS.hour ? "chat" : "hour";
    if (!allows(g.maxLasts, scope)) continue;
    if (typeof g.mineEnd === "number" && g.isPool !== true && nowS + end.seconds > g.mineEnd) continue;
    // (one for the chat with no timeout: until the chat is archived, as the chat's end says)
    const current = (g.timeout?.seconds === end.seconds && g.scope === scope) || (end.id === "chat" && g.scope === "chat" && typeof g.timeout?.seconds !== "number");
    out.push({
      id: end.id, scope, timeout: { kind, seconds: end.seconds },
      label: end.id === "chat" ? t("core-views.vault.lasts.chat") : spanText(end.seconds),
      ...(current ? { current: true } : {}),
    });
  }
  return out;
}

export class VaultGrantViews implements Owner {
  readonly #inner: Inner;
  readonly #marks = new Marks();
  /// What each station said, by workspace then station id; a station not read yet has none.
  readonly #read = new Map<string, Map<string, Read>>();
  /// The authorization and vault generations each workspace's reads were taken under: one moved on lets them go.
  readonly #gen = new Map<string, string>();
  /// Whether this device signs a change of an encrypted vault's grant (views/vault.ts).
  readonly #signs: (ws: string) => boolean;

  constructor(inner: Inner, signs: (ws: string) => boolean) {
    this.#inner = inner;
    this.#signs = signs;
  }

  owns(topic: Topic): boolean {
    return topic.topic === "vaultGrants";
  }

  /// Shown: every station of the workspace read again, what was read showing meanwhile.
  start(topic: Topic): void {
    const ws = String(topic.workspace ?? "");
    for (const s of grantStationsOf(this.#inner, ws)) this.#inner.scheduler.enqueue(s.address, `${s.address} vault-grants`, Priority.shown, this.read(s.address));
  }

  /// The generations `ws`'s grants are read under now.
  #genOf(ws: string): string {
    const g = this.#inner.store.readGen({ topic: "vaultGrants", workspace: ws });
    return `${g.authGen}/${g.vaultGen}`;
  }

  /// What was read of `ws` (null: every workspace, the account gone) let go of.
  forget(ws: string | null): void {
    if (ws === null) {
      const all = [...this.#read.keys()];
      this.#read.clear();
      this.#gen.clear();
      for (const w of all) this.#marks.touch(w);
      return;
    }
    if (this.#read.delete(ws)) this.#marks.touch(ws);
    this.#gen.delete(ws);
  }

  /// What was read of `ws` under generations since moved on let go of.
  #current(ws: string): void {
    const gen = this.#genOf(ws);
    if (this.#gen.has(ws) && this.#gen.get(ws) !== gen) this.#read.delete(ws);
    this.#gen.set(ws, gen);
  }

  /// Station `address`'s grants read again: what it said kept (none: from before them), or that it was not reached;
  /// what comes after the workspace's authorization or vault generation moved on is dropped.
  read(address: string): Effect.Effect<void> {
    const inner = this.#inner;
    const ws = ofAddress(address);
    const station = address.slice(ws.length + 1);
    const asked = this.#genOf(ws);
    const put = (r: Read) => Effect.sync(() => {
      if (this.#genOf(ws) !== asked) return;
      this.#current(ws);
      let byStation = this.#read.get(ws);
      if (byStation === undefined) this.#read.set(ws, (byStation = new Map()));
      byStation.set(station, r);
      this.#marks.touch(ws);
    });
    if (!grantsReached(inner, address)) return put({ offline: true });
    return Effect.catch(
      Effect.flatMap(ask(inner, address, "GET", "/vault/grants"), (r) => put(Array.isArray(get(r, "grants")) ? { grants: get(r, "grants") as J[] } : { offline: true })),
      (e: CoreError) => put(e.status === 404 ? { grants: [] } : { offline: true }),
    );
  }

  /// Whether any station of `ws` was read here (a stream coming back reads it again only then).
  watched(ws: string): boolean {
    return this.#read.has(ws);
  }

  /// The rows of `ws` as read, each with its station.
  rows(ws: string): { station: string; g: J }[] {
    const out: { station: string; g: J }[] = [];
    for (const [station, r] of this.#read.get(ws) ?? []) if ("grants" in r) for (const g of r.grants) if (isObject(g)) out.push({ station, g });
    return out;
  }

  compute(topic: Topic): Value | undefined {
    const inner = this.#inner;
    const ws = String(topic.workspace ?? "");
    const vault = typeof topic.vault === "string" && topic.vault !== "" ? topic.vault : null;
    const item = typeof topic.item === "string" && topic.item !== "" ? topic.item : null;
    this.#marks.read(ws);
    this.#current(ws);
    const stations = grantStationsOf(inner, ws);
    const read = this.#read.get(ws) ?? new Map<string, Read>();
    const names = new Map(stations.map((s) => [s.id, s.name]));
    const offlineStations = stations.filter((s) => read.get(s.id) !== undefined && !("grants" in read.get(s.id)!)).map((s) => ({ id: s.id, name: s.name }));
    const loading = stations.some((s) => read.get(s.id) === undefined);
    const nowMs = inner.host.nowMs();
    const clock = { now: nowMs, offsetMin: inner.host.utcOffsetMin(nowMs) };
    const nowS = Math.floor(nowMs / 1000);
    const all = this.rows(ws).filter(({ station, g }) => names.has(station) && typeof g.id === "string" && (typeof g.expiresAt !== "number" || g.expiresAt > nowS));
    // (how many of a chat's grants on its station may be taken back at once: 撤回此会话全部授权)
    const perSession = new Map<string, number>();
    for (const { station, g } of all) if (g.isPool !== true && g.canRevoke === true) perSession.set(`${station}\0${g.session}`, (perSession.get(`${station}\0${g.session}`) ?? 0) + 1);
    const canSign = this.#signs(ws);
    const groups = new Map<string, J>();
    for (const { station, g } of all) {
      if (vault !== null && (g.vault !== vault || g.item !== item)) continue;
      const key = `${g.vault}/${g.item}`;
      let group = groups.get(key);
      if (group === undefined) {
        groups.set(key, (group = {
          key, vault: String(g.vault), item: String(g.item), itemName: typeof g.itemName === "string" ? g.itemName : String(g.item),
          vaultName: typeof g.vaultName === "string" ? g.vaultName : "", vaultScope: String(g.vaultScope ?? "personal"), grants: [] as J[],
        }));
      }
      const plain = g.vaultScope === "plain";
      const sessionCount = g.isPool === true ? 0 : perSession.get(`${station}\0${g.session}`) ?? 0;
      group.grants.push({
        key: `${station}/${g.id}${g.isPool === true ? "/pool" : ""}`, id: String(g.id), station, stationName: names.get(station) ?? "",
        isPool: g.isPool === true, session: String(g.session ?? ""),
        title: g.isPool === true ? t("core-views.vault.grants.pool") : typeof g.chatTitle === "string" && g.chatTitle !== "" ? g.chatTitle : t("core-views.vault.grants.untitled"),
        mode: String(g.mode ?? ""), hosts: arr(g.hosts).filter((h) => typeof h === "string"), howText: howText(String(g.mode ?? ""), arr(g.hosts).filter((h) => typeof h === "string")),
        scope: String(g.scope ?? ""), ...(isObject(g.timeout) ? { timeout: { kind: String(g.timeout.kind), seconds: Number(g.timeout.seconds) } } : {}),
        ruleText: ruleText(String(g.scope ?? ""), isObject(g.timeout) ? g.timeout : undefined),
        expiresAt: stamp((typeof g.expiresAt === "number" ? g.expiresAt : nowS) * 1000, clock),
        endsSoon: (typeof g.expiresAt === "number" ? g.expiresAt : nowS) - nowS <= ENDS_SOON,
        uses: typeof g.uses === "number" ? g.uses : 0, usesText: t("core-views.vault.grants.uses", { n: String(typeof g.uses === "number" ? g.uses : 0) }),
        // (its line under its title: its station where the workspace has more than one, how it is given, its uses)
        lineText: [...(stations.length > 1 ? [names.get(station) ?? ""] : []), howText(String(g.mode ?? ""), arr(g.hosts).filter((h) => typeof h === "string")),
          t("core-views.vault.grants.uses", { n: String(typeof g.uses === "number" ? g.uses : 0) })].join(" · "),
        ...(typeof g.reusedFrom === "string" ? { reusedFrom: g.reusedFrom } : {}),
        ...(isObject(g.runOn) && typeof g.runOn.name === "string" ? { runOn: g.runOn.name } : {}),
        ...(isObject(g.cross) && typeof g.cross.workspaceName === "string" ? { crossWorkspace: g.cross.workspaceName } : {}),
        plain, canRevoke: g.canRevoke === true, canAmend: g.canAmend === true,
        amendOptions: amendOptionsOf(g, nowS), sessionCount,
      });
    }
    const vaultsShown = new Set([...groups.values()].map((x) => x.vault));
    const list = [...groups.values()]
      .map((x) => {
        x.grants.sort((a: J, b: J) => (a.isPool !== b.isPool ? (a.isPool ? -1 : 1) : a.expiresAt.at - b.expiresAt.at || (a.key < b.key ? -1 : 1)));
        const revocable = x.grants.filter((r: J) => r.canRevoke).length;
        return { ...x, showVault: vaultsShown.size > 1, revocable, countText: t("core-views.vault.grants.count", { n: String(x.grants.length) }) };
      })
      .sort((a, b) => (a.itemName < b.itemName ? -1 : a.itemName > b.itemName ? 1 : a.key < b.key ? -1 : 1));
    const count = list.reduce((n, x) => n + x.grants.length, 0);
    return {
      ok: {
        workspace: ws, ...(vault !== null ? { vault, item: item ?? "" } : {}), loading, canSign, count,
        countText: count > 0 ? t("core-views.vault.grants.count", { n: String(count) }) : t("core-views.vault.grants.none"),
        offlineStations,
        ...(offlineStations.length > 0 ? { offlineText: t("core-views.vault.grants.offline", { n: String(offlineStations.length), names: offlineStations.map((s) => s.name || s.id).join(t("core-views.list_separator")) }) } : {}),
        items: list,
      },
    };
  }
}

/// The grants views made, the owner of `vaultGrants`, and read again as each station says its grants changed and as its
/// stream comes back (only where they were read here before).
export function install(inner: Inner, signs: (ws: string) => boolean): VaultGrantViews {
  const views = new VaultGrantViews(inner, signs);
  inner.router.owners.push(views);
  inner.stations.also.push({
    event: (address, name) => {
      if (name === "vault-grants-changed") inner.scheduler.enqueue(address, `${address} vault-grants`, Priority.background, views.read(address));
    },
    read: (address) => (views.watched(ofAddress(address)) ? views.read(address) : Effect.void),
    resumed: (address) => (views.watched(ofAddress(address)) ? views.read(address) : Effect.void),
  });
  return views;
}
