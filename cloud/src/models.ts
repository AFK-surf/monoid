// What models can do and cost, for stations (GET /v1/models; station/src/models/module.ts asks): models.dev's catalog
// cut to what still.fail reads, keyed as a station keys a model (claude-opus-5-5, gpt-6.1-sol: without its maker, which
// it says as `maker`).
// What a model takes in and holds is its canonical entry's (models.json); its prices and effort levels are its maker's
// own (api.json, the provider its canonical id names): another provider's are what that one charges. Where models.dev
// is known to be wrong, CORRECTIONS says what is right. Made at most once an hour in each of Cloudflare's locations
// (the Cache API), and answered 304 to a station that has it already (its ETag).
import { etagMatches, normalizeEtag, reply } from "./auth";
import type { Env } from "./env";
import { reachedOrigin } from "./guests";

const CANONICAL = "https://models.dev/models.json";
const PROVIDERS = "https://models.dev/api.json";
const KEPT_SECONDS = 3600;

function popCache(): Cache | undefined {
  try {
    return (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;
  } catch {
    return undefined;
  }
}

function originOf(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

/**
 * Where this place (the PoP) keeps the catalog: under the Worker's own zone origin so Cloudflare's `caches.default`
 * keeps it for both `checkModels` and `serveModels`.
 */
export function popModelsKey(origin: string): string {
  return `${origin}/__internal/models-cache`;
}

/// A model's API prices, in dollars per million tokens.
export type Cost = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

/// What still.fail says of a model (station/src/accounts/catalog.ts reads it); a field not known is left out.
export type Facts = {
  name?: string;
  /// Who made it, as models.dev's canonical id names its lab (meta, tencent, stepfun…), and that lab's name where
  /// models.dev has one (its own API's: Meta, StepFun).
  maker?: string;
  makerName?: string;
  /// Its series as its name spells it (Muse, MiMo, LongCat).
  family?: string;
  input?: string[];
  reasoning?: boolean;
  efforts?: string[];
  context?: number;
  output?: number;
  cost?: Cost;
};

/// models.dev's mistakes or missing maker prices, by key: the fields to say instead, each checked against public list
/// prices.
export const CORRECTIONS: Record<string, Partial<Facts>> = {
  // Moonshot does not list these preview/flash models under `providers.moonshotai`; fill their public API list prices
  // so Kimi Code aliases (`kimi-for-coding`, `k3.2-flash`) inherit real list prices instead of showing unpriced.
  "kimi-k2.8-preview": { cost: { input: 1, output: 4, cacheRead: 0.25 } },
  "kimi-k3.2-flash": { cost: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 } },
};

/// Maker-owned subscription/coding-plan providers in models.dev whose model IDs alias the maker's canonical models
/// with `$0` subscription entries; their aliases inherit the canonical model's public list price.
const MAKER_PLAN_PROVIDERS: Record<string, readonly string[]> = {
  moonshotai: ["kimi-code-plan-global", "kimi-code-plan-cn"],
};

/// Providers that sell models of their own making by names no canonical entry has (abliterated-model-large-v2, made from
/// GLM-5.3): the prices they list for those names are the list prices. Only the price is taken, never what the model
/// it was made from can do.
const OWN_MODEL_PROVIDERS: readonly string[] = ["abliteration-ai"];

type Json = any;
const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const strings = (v: unknown) => (Array.isArray(v) && v.every((s) => typeof s === "string") ? (v as string[]) : undefined);

function costOf(raw: unknown): Cost | undefined {
  if (!isObject(raw)) return undefined;
  const [input, output] = [number(raw.input), number(raw.output)];
  if (input === undefined || output === undefined) return undefined;
  const cost: Cost = { input, output };
  const [cacheRead, cacheWrite] = [number(raw.cache_read), number(raw.cache_write)];
  if (cacheRead !== undefined) cost.cacheRead = cacheRead;
  if (cacheWrite !== undefined) cost.cacheWrite = cacheWrite;
  return cost;
}

/// The effort levels an entry's reasoning options name.
function effortsOf(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const levels = raw.filter((o) => isObject(o) && o.type === "effort").flatMap((o) => strings(o.values) ?? []);
  return levels.length > 0 ? [...new Set(levels)] : undefined;
}

/// The entry a maker sells a model by (`id`, maker/model) in its own API (`offered`, its api.json models): the one of the
/// model's own name; else the one it names as this model (`canonical_model_id`), as a maker may sell a model under
/// another name (DeepSeek's deepseek-flash is deepseek-v4.1-flash-1017); else, for a name without a date, the one of
/// its dated versions it sells (deepseek-v4.1-flash, as deepseek-v4.1-flash-1017). None where those differ in price.
function sold(offered: unknown, id: string): Record<string, any> | null {
  if (!isObject(offered)) return null;
  const own = id.slice(id.indexOf("/") + 1);
  if (isObject(offered[own])) return offered[own];
  const entries = Object.values(offered).filter(isObject);
  const named = (m: Record<string, any>) => (typeof m.canonical_model_id === "string" ? m.canonical_model_id.trim().toLowerCase() : "");
  const lower = id.toLowerCase();
  let found = entries.filter((m) => named(m) === lower);
  if (found.length === 0) found = entries.filter((m) => named(m).startsWith(`${lower}-`) && /^[0-9]{4,}$/.test(named(m).slice(lower.length + 1)));
  if (found.length === 0) return null;
  const price = JSON.stringify(costOf(found[0]!.cost) ?? null);
  return found.every((m) => JSON.stringify(costOf(m.cost) ?? null) === price) ? found[0]! : null;
}

/// A lab's name, as models.dev names its own API (StepFun for "StepFun (China)"); none where it sells none.
function labName(provider: unknown): string | undefined {
  const name = isObject(provider) && typeof provider.name === "string" ? provider.name.replace(/\s*\([^)]*\)\s*$/, "").trim() : "";
  return name !== "" ? name : undefined;
}

/// A model's series (models.dev's `family`: muse, mimo, claude-opus) as its name spells it (Muse, MiMo, Claude Opus);
/// none where the name does not have it (gpt-sol, of GPT-6.1 Sol).
function familyOf(family: unknown, name: unknown): string | undefined {
  if (typeof family !== "string" || family.trim() === "") return undefined;
  const words = family.trim().split(/[\s_-]+/).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const found = typeof name === "string" ? new RegExp(`(?<![a-z0-9])${words.join("[\\s_-]+")}`, "i").exec(name) : null;
  return found !== null ? found[0] : undefined;
}

/// The catalog from models.dev's canonical models (`canonical`, models.json) and its providers' (`providers`, api.json).
export function catalog(canonical: Json, providers: Json): Record<string, Facts> {
  const out: Record<string, Facts> = {};
  if (!isObject(canonical)) return out;
  for (const [id, m] of Object.entries(canonical)) {
    if (!isObject(m)) continue;
    const slash = id.indexOf("/");
    const [maker, own] = slash > 0 ? [id.slice(0, slash), id.slice(slash + 1)] : ["", id];
    const key = own.trim().toLowerCase();
    if (key === "" || key in out) continue;
    const f: Facts = {};
    if (typeof m.name === "string") f.name = m.name;
    if (maker !== "") f.maker = maker;
    const makerName = labName(providers?.[maker]);
    if (makerName !== undefined) f.makerName = makerName;
    const family = familyOf(m.family, m.name);
    if (family !== undefined) f.family = family;
    const input = strings(m.modalities?.input);
    if (input) f.input = input;
    if (typeof m.reasoning === "boolean") f.reasoning = m.reasoning;
    const context = number(m.limit?.context);
    if (context !== undefined) f.context = context;
    const output = number(m.limit?.output);
    if (output !== undefined) f.output = output;
    const made = sold(providers?.[maker]?.models, id);
    if (made !== null) {
      const efforts = effortsOf(made.reasoning_options);
      if (efforts) f.efforts = efforts;
      const cost = costOf(made.cost);
      if (cost) f.cost = cost;
    }
    out[key] = { ...f, ...CORRECTIONS[key] };
  }
  // A name a maker sells one of its own models by that no canonical entry has (DeepSeek's deepseek-flash, of
  // deepseek-v4.1-flash-1017): the model's facts, at that entry's prices. Sessions record the name they were sold
  // under, and without it showed no price at all. Another lab's model a maker resells is that maker's price, not its.
  const canonicalKeys = new Set(Object.keys(out));
  for (const maker of [...new Set(Object.keys(canonical).map((id) => id.slice(0, Math.max(id.indexOf("/"), 0))))].sort()) {
    if (maker === "") continue;
    for (const providerId of [maker, ...(MAKER_PLAN_PROVIDERS[maker] ?? [])]) {
      const offered = providers?.[providerId]?.models;
      if (!isObject(offered)) continue;
      const isPlan = providerId !== maker;
      for (const [own, m] of Object.entries(offered)) {
        const key = own.trim().toLowerCase();
        if (!isObject(m) || key === "" || key.includes("/") || key in out || typeof m.canonical_model_id !== "string") continue;
        const target = m.canonical_model_id.trim().toLowerCase();
        if (!target.startsWith(`${maker}/`)) continue;
        const of = target.slice(maker.length + 1);
        if (!canonicalKeys.has(of)) continue;
        const { cost: baseCost, efforts: baseEfforts, ...facts } = out[of]!;
        const f: Facts = { ...facts };
        const efforts = effortsOf(m.reasoning_options) ?? (isPlan ? baseEfforts : undefined);
        if (efforts) f.efforts = efforts;
        const cost = costOf(m.cost);
        const usableCost = cost && (!isPlan || cost.input > 0 || cost.output > 0) ? cost : isPlan ? baseCost : undefined;
        if (usableCost) f.cost = usableCost;
        out[key] = { ...f, ...CORRECTIONS[key] };
      }
    }
  }
  for (const providerId of OWN_MODEL_PROVIDERS) {
    const offered = providers?.[providerId]?.models;
    if (!isObject(offered)) continue;
    for (const [own, m] of Object.entries(offered)) {
      const key = own.trim().toLowerCase();
      const cost = isObject(m) ? costOf(m.cost) : undefined;
      if (key === "" || key.includes("/") || key in out || cost === undefined) continue;
      out[key] = { cost, ...CORRECTIONS[key] };
    }
  }
  return out;
}

/// A model's base key (without `[context]`), matching `station_sessions::base_model_key`.
function baseModelKey(id: string): string {
  let m = id.trim().toLowerCase();
  const bracket = m.indexOf("[");
  if (bracket >= 0) m = m.slice(0, bracket);
  const slash = m.lastIndexOf("/");
  if (slash >= 0) m = m.slice(slash + 1);
  const at = m.indexOf("@");
  if (at >= 0) m = m.slice(0, at);
  while (true) {
    const dot = m.indexOf(".");
    if (dot <= 0) break;
    const head = m.slice(0, dot);
    const rest = m.slice(dot + 1);
    if (!/^[a-z]+$/.test(head) || rest === "") break;
    m = rest;
  }
  if (m.startsWith("claude-")) m = m.replace(/(\d)\.(\d)/g, "$1-$2");
  m = m.replace(/-v\d+:\d+$/, "");
  m = m.replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "");
  return m;
}

/// Normalized provider model aliases (`baseModelKey(provider_model_id) -> canonical_key`) derived from models.dev's
/// `canonical_model_id` links across all providers. Excludes keys already present in `models`, `OWN_MODEL_PROVIDERS`
/// derivative names, and ambiguous aliases that map to more than one canonical model.
export function catalogAliases(
  canonical: Json,
  providers: Json,
  models: Record<string, Facts>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isObject(canonical) || !isObject(providers)) return out;
  const canonicalKeys = new Set<string>();
  for (const id of Object.keys(canonical)) {
    const slash = id.indexOf("/");
    const own = (slash > 0 ? id.slice(slash + 1) : id).trim().toLowerCase();
    if (own !== "" && own in models) canonicalKeys.add(own);
  }
  const ownProviders = new Set(OWN_MODEL_PROVIDERS);
  const seen = new Map<string, string | null>();
  for (const providerId of Object.keys(providers).sort()) {
    if (ownProviders.has(providerId)) continue;
    const offered = providers[providerId]?.models;
    if (!isObject(offered)) continue;
    for (const mid of Object.keys(offered).sort()) {
      const m = offered[mid];
      if (!isObject(m) || typeof m.canonical_model_id !== "string") continue;
      const cid = m.canonical_model_id.trim().toLowerCase();
      const slash = cid.indexOf("/");
      const target = slash > 0 ? cid.slice(slash + 1) : cid;
      if (target === "" || !canonicalKeys.has(target)) continue;
      const alias = baseModelKey(mid);
      if (alias === "" || alias === target || alias in models) continue;
      const prev = seen.get(alias);
      if (prev === undefined) seen.set(alias, target);
      else if (prev !== null && prev !== target) seen.set(alias, null);
    }
  }
  for (const alias of [...seen.keys()].sort()) {
    const target = seen.get(alias);
    if (target) out[alias] = target;
  }
  return out;
}

async function made(): Promise<Response> {
  const [canonical, providers] = await Promise.all([CANONICAL, PROVIDERS].map(async (url) => {
    const r = await fetch(url, { headers: { "user-agent": "stillfail-cloud" } });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      throw new Error(`${url} answered ${r.status}`);
    }
    return r.json();
  }));
  const models = catalog(canonical, providers);
  const aliases = catalogAliases(canonical, providers, models);
  const body = JSON.stringify({ models, aliases });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const etag = `"${[...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  return new Response(body, { headers: { "content-type": "application/json", etag, "cache-control": `public, max-age=${KEPT_SECONDS}` } });
}

/**
 * The catalog made afresh (the cron's, hourly): kept for this place's askers, and when it changed, every station told,
 * naming its ETag (they ask for it by that: `serveModels` makes it afresh where a place keeps an older one).
 */
/** The bindings checkModels reads: the Directory's alone by the one call it makes of it. */
type ModelsEnv = Pick<Env, "PUBLIC_ORIGIN"> & { DIRECTORY: { getByName(name: string): { modelsMade(etag: string): Promise<unknown> } } };

export async function checkModels(env: ModelsEnv): Promise<void> {
  const answer = await made();
  const etag = normalizeEtag(answer.headers.get("etag"));
  const cache = popCache();
  const origin = originOf(env.PUBLIC_ORIGIN);
  if (cache && origin) {
    try {
      await cache.put(popModelsKey(origin), answer);
    } catch (error) {
      console.error("models pop cache put failed:", error);
      await answer.body?.cancel().catch(() => {});
    }
  } else {
    await answer.body?.cancel().catch(() => {});
  }
  if (etag !== null) await env.DIRECTORY.getByName("primary").modelsMade(etag);
}

export async function serveModels(request: Request): Promise<Response> {
  const cache = popCache();
  const key = popModelsKey(reachedOrigin(request));
  let answer: Response | undefined;
  if (cache) {
    try {
      answer = await cache.match(key);
    } catch (error) {
      console.error("models pop cache match failed:", error);
    }
  }
  // Asked for by the catalog stations were told it changed to: one this place keeps from before is made afresh.
  const wanted = new URL(request.url).searchParams.get("v");
  if (answer && wanted !== null) {
    const kept = normalizeEtag(answer.headers.get("etag"));
    const want = normalizeEtag(wanted);
    if (kept === null || want === null || kept !== want) {
      await answer.body?.cancel().catch(() => {});
      answer = undefined;
    }
  }
  if (!answer) {
    try {
      answer = await made();
    } catch (error) {
      return reply({ error: "models_unavailable", message: (error as Error).message }, 502);
    }
    if (cache) {
      const copy = answer.clone();
      try {
        await cache.put(key, copy);
      } catch (error) {
        console.error("models pop cache put failed:", error);
        // (not waited for: a tee's branch is cancelled only with its other one)
        void copy.body?.cancel().catch(() => {});
      }
    }
  }
  const etag = normalizeEtag(answer.headers.get("etag"));
  // Stations ask again on their own (every few hours, an app starting): no cache of theirs keeps it.
  const headers = { etag: etag ?? "", "cache-control": "no-cache" };
  if (etag !== null && etagMatches(request.headers.get("if-none-match"), etag)) {
    await answer.body?.cancel().catch(() => {});
    return new Response(null, { status: 304, headers });
  }
  return new Response(answer.body, { headers: { ...headers, "content-type": "application/json" } });
}
