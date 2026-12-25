// What models can do and cost, as still.fail cloud last said (GET /v1/models, cloud/src/models.ts: models.dev's catalog
// with still.fail's corrections), by key (read/usage.ts modelKey). The models part (models/module.ts) asks for it and
// tells it here; until it has, or for a model it does not name, the station's own tables (read/usage.ts PRICES,
// accounts/models.ts VISION) answer alone.
import { modelKey, splitAgyTier } from "../read/usage.ts";

/// A model's API prices, in dollars per million tokens.
export type Cost = { input: number; output: number; cacheRead?: number; cacheWrite?: number };

/// What the catalog says of a model; a field it does not know is left out.
export type Facts = {
  name?: string;
  /// Who made it (the lab models.dev names: meta, tencent…), its name where the cloud has one, and its series as its
  /// name spells it (Muse, MiMo).
  maker?: string;
  makerName?: string;
  family?: string;
  /// What it reads: text, image, pdf, audio, video.
  input?: string[];
  reasoning?: boolean;
  /// The effort levels its maker takes (low, medium, high, xhigh, max…).
  efforts?: string[];
  /// Its context window and most output, in tokens.
  context?: number;
  output?: number;
  cost?: Cost;
};

/// The most a model takes and gives in one place.
export type Limits = { context?: number; output?: number };

let told = new Map<string, Facts>();
let providerTold = new Map<string, Facts>();
/// The context and output each provider's own list gives its models, by the address it answers at, then by model id.
let providerLimits = new Map<string, Map<string, Limits>>();
let catalogSnapshot: Record<string, Facts> = {};
let catalogVersion = 0;

const isObject = (v: unknown): v is Record<string, any> => v !== null && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
const posInt = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && Number.isInteger(v) && v > 0 && v <= 2_147_483_647 ? v : undefined;
const nonNegNumber = (v: unknown): number | undefined => {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : undefined;
  if (typeof v === "string") {
    const t = v.trim();
    if (t === "") return undefined;
    const n = Number(t);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  }
  return undefined;
};
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined);

function mergeFacts(base: Facts | undefined, over: Facts | undefined): Facts | null {
  if (base === undefined && over === undefined) return null;
  if (base === undefined) return over!;
  if (over === undefined) return base;
  const merged: Facts = { ...base, ...over };
  if (over.cost !== undefined) merged.cost = over.cost;
  else if (base.cost !== undefined) merged.cost = base.cost;
  return merged;
}

function rebuildSnapshot(): void {
  const out: Record<string, Facts> = {};
  for (const [k, v] of providerTold) out[k] = v;
  for (const [k, v] of told) {
    const merged = mergeFacts(out[k], v);
    if (merged !== null) out[k] = merged;
  }
  catalogSnapshot = out;
  catalogVersion += 1;
}

function extractProviderCost(raw: Record<string, any>): Cost | undefined {
  const validPerMillion = (v: unknown) => {
    const n = number(v);
    return n !== undefined && n <= 10_000 ? n : undefined;
  };
  const scalePerToken = (v: unknown) => {
    const n = nonNegNumber(v);
    if (n === undefined || n > 0.01) return undefined;
    return Math.round(n * 1_000_000 * 1_000_000) / 1_000_000;
  };
  // 1. OpenCode / models.dev `cost` (already USD per 1M tokens).
  if (isObject(raw.cost)) {
    const input = validPerMillion(raw.cost.input);
    const output = validPerMillion(raw.cost.output);
    if (input !== undefined && output !== undefined) {
      const c: Cost = { input, output };
      const cr = validPerMillion(raw.cost.cacheRead ?? raw.cost.cache_read);
      const cw = validPerMillion(raw.cost.cacheWrite ?? raw.cost.cache_write);
      if (cr !== undefined) c.cacheRead = cr;
      if (cw !== undefined) c.cacheWrite = cw;
      return c;
    }
  }
  // 2. Featherless / Together / OpenRouter `pricing`.
  if (isObject(raw.pricing)) {
    const p = raw.pricing;
    const numIn = validPerMillion(p.input);
    const numOut = validPerMillion(p.output);
    if (numIn !== undefined && numOut !== undefined) {
      const c: Cost = { input: numIn, output: numOut };
      const cr = validPerMillion(p.cacheRead ?? p.cache_read);
      const cw = validPerMillion(p.cacheWrite ?? p.cache_write);
      if (cr !== undefined) c.cacheRead = cr;
      if (cw !== undefined) c.cacheWrite = cw;
      return c;
    }
    const tokIn = scalePerToken(p.prompt);
    const tokOut = scalePerToken(p.completion);
    if (tokIn !== undefined && tokOut !== undefined) {
      const c: Cost = { input: tokIn, output: tokOut };
      const cr = scalePerToken(p.input_cache_read);
      const cw = scalePerToken(p.input_cache_write);
      if (cr !== undefined) c.cacheRead = cr;
      if (cw !== undefined) c.cacheWrite = cw;
      return c;
    }
  }
  return undefined;
}

/// Extracts normalized model facts (context, output, input modalities, pricing) from an OpenAI-compatible `/v1/models`
/// response body (OpenRouter, Featherless, OpenCode, Hugging Face, Together, Fireworks, Groq, vLLM, etc.).
export function extractProviderModelFacts(body: unknown, dropBatch = true): Record<string, Facts> {
  const list = Array.isArray((body as any)?.data)
    ? (body as any).data
    : Array.isArray((body as any)?.models)
      ? (body as any).models
      : Array.isArray((body as any)?.items)
        ? (body as any).items
        : Array.isArray(body)
          ? body
          : [];
  const out: Record<string, Facts> = {};
  for (const item of list) {
    if (!isObject(item) || typeof item.id !== "string" || item.id === "") continue;
    if (dropBatch && item.id.endsWith(":batch")) continue;
    const f: Facts = {};
    const limit = isObject(item.limit) ? item.limit : undefined;
    const top = isObject(item.top_provider) ? item.top_provider : undefined;
    const context =
      posInt(item.context_length) ??
      posInt(item.context_window) ??
      posInt(limit?.context) ??
      posInt(top?.context_length) ??
      posInt(item.max_model_len);
    if (context !== undefined) f.context = context;
    const output =
      posInt(item.max_completion_tokens) ??
      posInt(item.max_output_tokens) ??
      posInt(limit?.output) ??
      posInt(top?.max_completion_tokens);
    if (output !== undefined) f.output = output;
    const archInput = isObject(item.architecture) ? strings(item.architecture.input_modalities) : undefined;
    const modInput = isObject(item.modalities) ? strings(item.modalities.input) : undefined;
    if (archInput && archInput.length > 0) {
      f.input = archInput;
    } else if (modInput && modInput.length > 0) {
      f.input = modInput;
    } else {
      const imgFlag =
        isObject(item.features) && typeof item.features.image_input === "boolean"
          ? item.features.image_input
          : typeof item.supports_image_input === "boolean"
            ? item.supports_image_input
            : undefined;
      if (imgFlag === true) f.input = ["text", "image"];
      else if (imgFlag === false) f.input = ["text"];
    }
    const cost = extractProviderCost(item);
    if (cost !== undefined) f.cost = cost;
    if (f.context !== undefined || f.output !== undefined || f.input !== undefined || f.cost !== undefined) {
      out[item.id] = f;
    }
  }
  return out;
}

/// One model's facts as the cloud wrote them, those of a shape not known dropped.
function factsOf(raw: unknown): Facts | null {
  if (!isObject(raw)) return null;
  const f: Facts = {};
  if (typeof raw.name === "string") f.name = raw.name;
  for (const k of ["maker", "makerName", "family"] as const) if (typeof raw[k] === "string" && raw[k] !== "") f[k] = raw[k];
  const input = strings(raw.input);
  if (input) f.input = input;
  if (typeof raw.reasoning === "boolean") f.reasoning = raw.reasoning;
  const efforts = strings(raw.efforts);
  if (efforts) f.efforts = efforts;
  const context = number(raw.context);
  if (context !== undefined) f.context = context;
  const output = number(raw.output);
  if (output !== undefined) f.output = output;
  if (isObject(raw.cost)) {
    const [input, output] = [number(raw.cost.input), number(raw.cost.output)];
    if (input !== undefined && output !== undefined) {
      f.cost = { input, output };
      const [cacheRead, cacheWrite] = [number(raw.cost.cacheRead), number(raw.cost.cacheWrite)];
      if (cacheRead !== undefined) f.cost.cacheRead = cacheRead;
      if (cacheWrite !== undefined) f.cost.cacheWrite = cacheWrite;
    }
  }
  return f;
}

/// Takes the catalog's `models` (as GET /v1/models answers them) in place of what it said before; gives how many it named.
export function learn(models: unknown): number {
  const next = new Map<string, Facts>();
  if (isObject(models)) {
    for (const [id, raw] of Object.entries(models)) {
      const f = factsOf(raw);
      if (f !== null) next.set(modelKey(id), f);
    }
  }
  told = next;
  rebuildSnapshot();
  return next.size;
}

const withoutSuffix = (key: string) => (key.includes("[") ? key.slice(0, key.indexOf("[")) : key);

/// Merges provider-discovered `/v1/models` metadata as a fallback behind the authoritative cloud catalog. `at`: the
/// addresses the provider answers at, whose own limits these are (`limitsAt`), in place of those it listed before.
export function learnFromProvider(models: Record<string, Facts>, at: (string | undefined)[] = []): number {
  const limits = new Map<string, Limits>();
  for (const [id, { context, output }] of Object.entries(models)) if (context !== undefined || output !== undefined) limits.set(id.toLowerCase(), { context, output });
  for (const url of at) if (url !== undefined && limits.size > 0) providerLimits.set(url, limits);
  let added = 0;
  for (const [id, raw] of Object.entries(models)) {
    const f = factsOf(raw);
    if (f === null) continue;
    const key = modelKey(id);
    if (key === "") continue;
    const merged = mergeFacts(providerTold.get(key), f);
    if (merged !== null) {
      providerTold.set(key, merged);
      added += 1;
    }
  }
  if (added > 0) rebuildSnapshot();
  return added;
}

/// Clears provider-discovered fallback facts (for tests).
export function clearProviderFacts(): void {
  providerLimits = new Map();
  if (providerTold.size === 0) return;
  providerTold = new Map();
  rebuildSnapshot();
}

/// The current catalog and its change counter, for worker threads that answer reads off the main thread.
export const catalog = (): { version: number; models: Record<string, Facts> } => ({ version: catalogVersion, models: catalogSnapshot });

/// The keys of the models the catalog names.
export const named = (): string[] => [...told.keys()];

function lookupMap(map: Map<string, Facts>, bare: string): Facts | undefined {
  const direct = map.get(bare);
  if (direct !== undefined) return direct;
  const split = splitAgyTier(bare);
  return split === null ? undefined : map.get(split.model);
}

/// What the catalog says of a model, however a profile spells it (anthropic/claude-opus-5-5[1m] is claude-opus-5-5,
/// gemini-4-hydrogen-high falls back to gemini-4-hydrogen); null for one it does not name.
export function facts(model: string): Facts | null {
  const bare = withoutSuffix(modelKey(model));
  const cloud = lookupMap(told, bare);
  const prov = lookupMap(providerTold, bare);
  return mergeFacts(prov, cloud);
}

/// A model's context and output at one provider (its route's address): the smaller of what the provider lists and the
/// catalog says. Why: a provider may serve a model with less context than its maker does (Featherless's Kimi K3.1 Pro
/// takes 262144 tokens, Kimi's 1048576), and refuses a request past its own. Another provider's list never counts
/// against one that lists the model itself.
export function limitsAt(model: string, baseURL: string | undefined): Limits {
  const known = facts(model);
  const own = baseURL === undefined ? undefined : providerLimits.get(baseURL)?.get(withoutSuffix(model.toLowerCase()));
  const cloud = lookupMap(told, withoutSuffix(modelKey(model)));
  const least = (k: keyof Limits) => {
    const listed = own?.[k];
    if (listed === undefined) return known?.[k];
    return Math.min(listed, cloud?.[k] || listed);
  };
  return { context: least("context"), output: least("output") };
}
