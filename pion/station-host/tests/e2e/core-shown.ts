// A station's value as a client core shows it, for what of it the station sent: every field its shape
// (shared/shapes/schema.ts) requires and the station leaves to the core (the words and figures the core makes of it:
// a machine's `summary`, `meters`, …; an overview's words) put in as its type's default (shared/conform.ts `defaultOf`),
// everything the station sent left as it came. Put through `conformTy`, it says whether the cores read what the
// station sends as it is sent: a field of the wrong type, or an item of a list the shape drops (a word of an open set
// no core knows), is still what conform says it is.
import { defaultOf } from "../../../../shared/conform.ts";
import { SHAPES } from "../../../../shared/shapes/schema.ts";
import type { Ty } from "../../../../shared/shapes/dsl.ts";

type J = Record<string, unknown>;
const isObject = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);

/// `value` as shape `ty` with each field a struct of it requires that it lacks, at any depth, as its type's default.
function filled(ty: Ty, value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof ty === "object") {
    if ("opt" in ty) return filled(ty.opt, value);
    if ("vec" in ty) return Array.isArray(value) ? value.map((v) => filled(ty.vec, v)) : value;
    if ("map" in ty) return isObject(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, filled(ty.map, v)])) : value;
    return Array.isArray(value) ? value.map((v, i) => (i < ty.tuple.length ? filled(ty.tuple[i]!, v) : v)) : value;
  }
  const s = SHAPES[ty];
  if (!isObject(value) || s === undefined) return value;
  if (s.kind === "tagged") {
    const variant = s.variants[String(value[s.tag])];
    return variant === undefined || !(s.content in value) ? value : { ...value, [s.content]: filled(variant, value[s.content]) };
  }
  if (s.kind !== "struct") return value;
  const out: J = { ...value };
  for (const f of s.fields) {
    if (f.name in out) out[f.name] = filled(f.ty, out[f.name]);
    else if (!f.default && !(typeof f.ty === "object" && "opt" in f.ty)) out[f.name] = defaultOf(f.ty);
  }
  return out;
}

/// The fields of a shape the cores say in words of their own in place of what the station sent (an overview's: a Mac's
/// grants, a Windows station's running as administrator and its screen service, where its chats are copied:
/// `client/core-ts/src/present.ts` `overview`), shown only as the core makes them: left out here, as the core leaves
/// out one it has no words of.
const WORDED: Record<string, readonly string[]> = { Overview: ["permissions", "elevation", "screenService", "copies"] };

/// `value` as a core shows shape `shape`: what the core makes of it put in as its type's default, at any depth.
export function asCoreShows(shape: string, value: unknown): unknown {
  if (SHAPES[shape] === undefined) throw new Error(`no shape ${shape}`);
  if (!isObject(value)) return value;
  const sent: J = { ...value };
  for (const k of WORDED[shape] ?? []) delete sent[k];
  return filled(shape, sent);
}

/// What a core makes of a machine's reading itself (`client/core-ts/src/present.ts` `host`, the Pion core's `present`):
/// its words and meters, and each GPU's dial of what the station said of it.
const HOST_MADE = ["summary", "line", "facts", "meters", "identity", "uptimeText", "madeOf", "usage", "stationText", "egressText"];

/// A station's machine reading (`GET /host`, `event: host`) as the cores show it: what they make of it as its type's
/// default, everything else as the station sent it (a field it leaves out is still missing); a station from before the
/// name said its own memory as `emberRssBytes`.
export function shownHost(h: unknown): unknown {
  if (!isObject(h)) return h;
  const o: J = { ...h };
  delete o.emberRssBytes;
  o.stationRssBytes = typeof h.stationRssBytes === "number" ? h.stationRssBytes : typeof h.emberRssBytes === "number" ? h.emberRssBytes : 0;
  const host = SHAPES.Host;
  if (host?.kind !== "struct") throw new Error("Host is no struct shape");
  for (const f of host.fields) if (HOST_MADE.includes(f.name)) o[f.name] = defaultOf(f.ty);
  o.gpus = filled({ vec: "HostGpu" }, Array.isArray(h.gpus) ? h.gpus : []);
  return o;
}
