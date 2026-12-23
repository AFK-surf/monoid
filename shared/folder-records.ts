// Personal folders travel with a device. Never discard a tombstone to fit a union.
import { createHash } from "node:crypto";
import { newerRecord } from "./preset-records.ts";

type Version = { rev: number; updatedAt: number };
export type FolderRecord = Version & { id: string; name: string; prompt?: string; refs?: string[]; icon?: string };
export type GoneFolderRecord = Version & { id: string; gone: true };
export type FolderOrderRecord = Version & { top?: string[]; byFolder?: Record<string, string[]> };
export type UserFoldersDoc = {
  folders: Record<string, FolderRecord | GoneFolderRecord>;
  order?: FolderOrderRecord;
  migratedFromProjects?: { at: number; rev: number };
  migratedStations?: Record<string, number>;
};

export function legacyFolderId(name: string): string {
  return "p_" + createHash("sha256").update(name).digest("hex").slice(0,12);
}

export function folderId(id: unknown): id is string {
  return typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id);
}

export function folderName(name: unknown): name is string {
  return typeof name === "string" && !!name.trim() && name.length <= 80 && !/[,\p{Cc}]/u.test(name);
}

function requireField(ok: unknown): asserts ok {
  if (!ok) throw new Error("invalid folder record");
}

function object(v: unknown): Record<string, unknown> {
  requireField(v && typeof v === "object" && !Array.isArray(v));
  return v as Record<string, unknown>;
}

function integer(n: unknown, min = 0): number {
  requireField(typeof n === "number" && Number.isSafeInteger(n) && n >= min);
  return n;
}

function version(r: Record<string, unknown>): Version {
  return { rev: integer(r.rev, 1), updatedAt: integer(r.updatedAt) };
}

function sessions(xs: unknown, top = false): string[] {
  requireField(Array.isArray(xs));
  for (const x of xs) {
    requireField(typeof x === "string" && (top && x.startsWith("folder:") ? folderId(x.slice(7)) : /^[^/]+\/.+$/.test(x)));
  }
  return [...new Set<string>(xs)];
}

export const FOLDER_BYTES = 1024 * 1024;

function bounded(doc: UserFoldersDoc): UserFoldersDoc {
  if (Buffer.byteLength(JSON.stringify(doc)) > FOLDER_BYTES) throw new RangeError("folders exceed 1 MiB");
  return doc;
}

export function userFoldersOf(raw: unknown): UserFoldersDoc {
  const d = object(raw);
  const doc: UserFoldersDoc = { folders: {} };
  doc.folders = Object.fromEntries(Object.entries(object(d.folders)).map(([id, x]): [string, FolderRecord | GoneFolderRecord] => {
    const r = object(x);
    requireField(folderId(id) && r.id === id);
    if (r.gone === true) return [id, { id, gone: true, ...version(r) }];
    requireField(r.gone === undefined && folderName(r.name));
    const f: FolderRecord = { id, name: r.name, ...version(r) };
    if (r.prompt !== undefined) {
      requireField(typeof r.prompt === "string" && r.prompt.length <= 4000);
      f.prompt = r.prompt;
    }
    if (r.icon !== undefined) {
      requireField(typeof r.icon === "string");
      const icon = r.icon.trim();
      requireField(icon.length <= 64 && !/\p{Cc}|^(data|https?):/iu.test(icon));
      requireField(!icon.startsWith("glyph:") || /^glyph:[a-zA-Z0-9-]+(:[a-z]+)?$/.test(icon));
      if (icon) f.icon = icon;
    }
    if (r.refs !== undefined) {
      requireField(Array.isArray(r.refs) && r.refs.length <= 50);
      f.refs = [...new Set(r.refs.map((s: unknown) => {
        requireField(typeof s === "string" && s.trim().length <= 512);
        return s.trim();
      }).filter(Boolean))];
    }
    return [id, f];
  }));
  if (d.order !== undefined) {
    const o = object(d.order);
    doc.order = version(o);
    if (o.top !== undefined) doc.order.top = sessions(o.top, true);
    if (o.byFolder !== undefined) doc.order.byFolder = Object.fromEntries(Object.entries(object(o.byFolder)).map(([id, list]) => {
      requireField(folderId(id));
      return [id, sessions(list)];
    }));
  }
  if (d.migratedFromProjects !== undefined) {
    const m = object(d.migratedFromProjects);
    doc.migratedFromProjects = { rev: integer(m.rev, 1), at: integer(m.at) };
  }
  if (d.migratedStations !== undefined) doc.migratedStations = Object.fromEntries(Object.entries(object(d.migratedStations)).map(([k,v]) => [k, integer(v)]));
  return bounded(doc);
}

export function mergeUserFolders(a: UserFoldersDoc, b: UserFoldersDoc): UserFoldersDoc {
  const rows = new Map(Object.entries(a.folders));
  for (const [id, r] of Object.entries(b.folders)) {
    const old = rows.get(id);
    rows.set(id, old ? newerRecord(old,r) : r);
  }
  const doc: UserFoldersDoc = { folders: Object.fromEntries(rows) };
  for (const d of [a,b]) {
    if (d.order) doc.order = doc.order ? newerRecord(doc.order, d.order) : d.order;
    const m = d.migratedFromProjects;
    const old = doc.migratedFromProjects;
    if (m && (!old || m.rev > old.rev || (m.rev === old.rev && m.at > old.at))) doc.migratedFromProjects = m;
  }
  if (a.migratedStations || b.migratedStations) {
    const times = new Map(Object.entries(a.migratedStations ?? {}));
    for (const [k,t] of Object.entries(b.migratedStations ?? {})) times.set(k, Math.max(times.get(k) ?? 0,t));
    doc.migratedStations = Object.fromEntries(times);
  }
  return bounded(doc);
}
