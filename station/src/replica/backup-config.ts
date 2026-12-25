// Backup targets configuration (config.json `backup`): which workspace stations keep this station's copies (auto
// rendezvous or a manual list, empty for none), whether this station accepts copies of others, and any external
// S3/R2-compatible object storage targets (end-to-end encrypted before leaving the station).
// Secrets (`secretAccessKey`, `encryptionKey`) stay in config.json (0600) and are never returned in overview or GET.
import { createHash, randomBytes } from "node:crypto";
import { maskValue } from "../ops/agent-env.ts";
import { STATION, WORKSPACE } from "./format.ts";

export type S3TargetConfig = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix?: string;
  forcePathStyle?: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  encryptionKey: string;
  includeAttachments?: boolean;
  includeTranscripts?: boolean;
};

export type NormalizedS3Target = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  encryptionKey: string;
  includeAttachments?: boolean;
  includeTranscripts: boolean;
  /// The workspace whose bucket it is: its chats alone go there (`takesWs`). Null: not known yet, so nothing goes there.
  ws: string | null;
  /// One of `backup.s3`, from when every workspace's chats went to every target: what the others left there is still read
  /// and deleted there (`readsWs`).
  legacy: boolean;
};

/// A target's fields alone, as a client of its bucket needs them.
export type S3Connection = Omit<NormalizedS3Target, "ws" | "legacy">;

/// Whether workspace `ws`'s chats are written to `t`: it is that workspace's own.
export const takesWs = (t: Pick<NormalizedS3Target, "ws">, ws: string | null): boolean => ws !== null && t.ws === ws;

/// Whether what workspace `ws` keeps in `t` is read and deleted there: its own, or one that took every workspace's.
export const readsWs = (t: Pick<NormalizedS3Target, "ws" | "legacy">, ws: string | null): boolean => t.legacy || takesWs(t, ws);

/// config.json `workspaceBackups`: whose each target is. A station from before reads `backup.s3` alone, so a workspace's
/// own targets are kept apart: it would send every workspace's chats to them.
export type WorkspaceBackups = {
  /// The workspace each target of `backup.s3` belongs to, by its id: the home one as this build first read it, whatever
  /// the home one is since.
  owners?: Record<string, string>;
  /// Each workspace's own targets.
  s3?: Record<string, (S3TargetConfig | KeptTarget)[]>;
  /// The workspaces whose chats stopped going to another's target, and since when: their managers' apps tell them once
  /// for each time (the core's `cc_notices.pion`), so it is written once and kept.
  stopped?: Record<string, { at: number }>;
};

/// An entry of `backup.s3` this build does not read: another kind of target (a newer build's, or the Pion station's
/// `broker`), or one malformed. Never used and never shown, but written back as it is: it holds the only copy of its keys.
export type KeptTarget = { readonly kept: unique symbol };

export type BackupConfig = {
  includeAttachments?: boolean;
  includeTranscripts?: boolean;
  stations?: "auto" | string[];
  acceptOthers?: boolean;
  s3?: (S3TargetConfig | KeptTarget)[];
  /// The most every backup upload together may take of the uplink, in megabits a second (0: no limit).
  uploadMbps?: number;
  /// Days a conversation stays archived before its chat, transcripts and uploads leave the disk, once a
  /// transcript-carrying S3/R2 target holds its immutable cloud archive (replica/cloud-archive.ts; 0: never).
  evictArchivedAfterDays?: number;
};

export type NormalizedBackupConfig = {
  includeAttachments?: boolean;
  includeTranscripts?: boolean;
  mode: "auto" | "manual";
  stations: string[];
  acceptOthers: boolean;
  /// `readBackupConfig` always sets both: false where the config says nothing of `stations`, or of `acceptOthers` (a station
  /// nobody set it on takes no copies, yet keeps those it holds).
  stationsSet?: boolean;
  acceptOthersSet?: boolean;
  s3: NormalizedS3Target[];
  /// The entries of `backup.s3` this build does not read (`KeptTarget`).
  unread?: KeptTarget[];
  /// The same of each workspace's own targets.
  unreadOwn?: Record<string, KeptTarget[]>;
  /// `readBackupConfig` always sets it (DEFAULT_UPLOAD_MBPS unless configured).
  uploadMbps?: number;
  /// `readBackupConfig` always sets it (DEFAULT_EVICT_ARCHIVED_AFTER_DAYS unless configured).
  evictArchivedAfterDays?: number;
};

export type S3TargetStatus = {
  to: number;
  at: number | null;
  error: string | null;
  reason: "offline" | "old" | "error" | null;
};

export type BackupPeerView = {
  station: string;
  name: string;
  acceptOthers: boolean;
  online: boolean;
};

export type S3TargetView = {
  id: string;
  name: string;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  forcePathStyle: boolean;
  accessKeyMask: string;
  keyFingerprint: string;
  includeAttachments?: boolean;
  includeTranscripts: boolean;
  /// Other workspaces' conversations still only here (a number alone: whose they are is not said).
  othersHeld?: number;
  to: number;
  at: number | null;
  error: string | null;
  reason: "offline" | "old" | "error" | null;
};

export type BackupView = {
  includeAttachments?: boolean;
  includeTranscripts?: boolean;
  canCompact?: boolean;
  /// Whether this viewer changes the S3 targets; absent for one who manages nothing here.
  canEditS3?: boolean;
  mode: "auto" | "manual";
  stations: string[];
  acceptOthers: boolean;
  peers: BackupPeerView[];
  s3: S3TargetView[];
  s3Version?: string;
  /// Since when this workspace's chats no longer go to another workspace's bucket, while it has none of its own.
  s3StoppedAt?: number;
  /// Its archived conversations still only in another workspace's bucket, being brought back here; `short`: the bytes the
  /// disk lacks for the next one.
  s3Returning?: { left: number; short?: number };
  /// The most backup uploads take of the uplink, in megabits a second (0: no limit).
  uploadMbps: number;
  /// Days archived before a conversation held by a cloud archive leaves the disk (0: never).
  evictArchivedAfterDays: number;
};

export const S3_ID = /^[a-z0-9_-]{1,32}$/;
export const ENC_KEY = /^[0-9a-f]{64}$/;
export const S3_BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
export const DEFAULT_PREFIX = "stillfail-backup";
export const DEFAULT_REGION = "auto";
/// What backups take of the uplink unless set: a first copy of many GB must not fill a home line (replica/pace.ts).
export const DEFAULT_UPLOAD_MBPS = 8;
/// Days an archived conversation stays on the disk once a cloud archive holds it, unless set ("没有在云端归档的，不删").
export const DEFAULT_EVICT_ARCHIVED_AFTER_DAYS = 7;
/// The most `evictArchivedAfterDays` may be (ten years).
export const MAX_EVICT_ARCHIVED_AFTER_DAYS = 3650;

const isMbps = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isEvictDays = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_EVICT_ARCHIVED_AFTER_DAYS;
const EVICT_DAYS_ERROR = `must be a whole number of days from 0 to ${MAX_EVICT_ARCHIVED_AFTER_DAYS} (0: never)`;

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export function normalizePrefix(prefix: unknown): string {
  if (prefix === undefined || prefix === null) return DEFAULT_PREFIX;
  if (typeof prefix !== "string") throw new Error("s3.prefix must be a string");
  return prefix.trim().replace(/^\/+|\/+$/g, "");
}

export function validateEndpoint(endpoint: unknown): string {
  if (typeof endpoint !== "string" || endpoint.trim() === "") throw new Error("s3.endpoint is required");
  let u: URL;
  try {
    u = new URL(endpoint.trim());
  } catch {
    throw new Error("s3.endpoint must be a valid URL");
  }
  const host = u.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopback)) {
    throw new Error("s3.endpoint must use https:// (http:// is allowed only for loopback)");
  }
  if (u.search !== "" || u.hash !== "") throw new Error("s3.endpoint must not contain query or fragment");
  return u.toString().replace(/\/+$/, "");
}

export function validateBucket(bucket: unknown): string {
  if (typeof bucket !== "string" || !S3_BUCKET.test(bucket) || bucket.includes("..")) {
    throw new Error("s3.bucket must be a valid S3 bucket name (3-63 lowercase letters, digits, dots, or hyphens)");
  }
  return bucket;
}

export function keyFingerprint(encryptionKey: string): string {
  if (!ENC_KEY.test(encryptionKey)) return "";
  return createHash("sha256").update(Buffer.from(encryptionKey, "hex")).digest("hex").slice(0, 8);
}

/// A target of another kind than S3 (a Cloud Broker's, which the Pion station uses): this build leaves it alone.
export const isOtherKind = (raw: Record<string, unknown>): boolean =>
  raw.kind !== undefined && raw.kind !== null && !(typeof raw.kind === "string" && ["", "s3"].includes(raw.kind.trim()));

export function normalizeS3Target(raw: unknown, index: number): S3Connection {
  if (!isObject(raw)) throw new Error(`backup.s3[${index}] must be an object`);
  if (isOtherKind(raw)) throw new Error(`backup.s3[${index}].kind must be "s3"`);
  const id = raw.id;
  if (typeof id !== "string" || !S3_ID.test(id)) throw new Error(`backup.s3[${index}].id must match /^[a-z0-9_-]{1,32}$/`);
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (name === "") throw new Error(`backup.s3[${index}].name is required`);
  const endpoint = validateEndpoint(raw.endpoint);
  const region = raw.region === undefined || raw.region === null || raw.region === ""
    ? DEFAULT_REGION
    : typeof raw.region === "string"
      ? raw.region.trim()
      : (() => { throw new Error(`backup.s3[${index}].region must be a string`); })();
  const bucket = validateBucket(raw.bucket);
  const prefix = normalizePrefix(raw.prefix);
  if (raw.forcePathStyle !== undefined && typeof raw.forcePathStyle !== "boolean") {
    throw new Error(`backup.s3[${index}].forcePathStyle must be a boolean`);
  }
  const forcePathStyle = raw.forcePathStyle !== false;
  const accessKeyId = typeof raw.accessKeyId === "string" ? raw.accessKeyId.trim() : "";
  if (accessKeyId === "") throw new Error(`backup.s3[${index}].accessKeyId is required`);
  const secretAccessKey = typeof raw.secretAccessKey === "string" ? raw.secretAccessKey : "";
  if (secretAccessKey === "") throw new Error(`backup.s3[${index}].secretAccessKey is required`);
  const encryptionKey = typeof raw.encryptionKey === "string" ? raw.encryptionKey : "";
  if (!ENC_KEY.test(encryptionKey)) throw new Error(`backup.s3[${index}].encryptionKey must be a 64-character lowercase hex string`);
  if (raw.includeTranscripts !== undefined && typeof raw.includeTranscripts !== "boolean") {
    throw new Error(`backup.s3[${index}].includeTranscripts must be a boolean`);
  }
  if (raw.includeAttachments !== undefined && typeof raw.includeAttachments !== "boolean") throw new Error(`backup.s3[${index}].includeAttachments must be a boolean`);
  const includeAttachments = raw.includeAttachments !== false;
  const includeTranscripts = raw.includeTranscripts !== false;
  return { id, name, endpoint, region, bucket, prefix, forcePathStyle, accessKeyId, secretAccessKey, encryptionKey, includeAttachments, includeTranscripts };
}

/// Validates `config.json`'s `backup` section (accounts/check.ts).
export function checkBackupConfig(raw: unknown): void {
  if (raw === undefined || raw === null) return;
  if (!isObject(raw)) throw new Error("backup must be an object");
  checkContent(raw);
  if (raw.stations !== undefined && raw.stations !== null && raw.stations !== "auto") {
    if (!Array.isArray(raw.stations) || raw.stations.some((s) => typeof s !== "string" || !STATION.test(s))) {
      throw new Error("backup.stations must be \"auto\" or an array of station ids");
    }
  }
  if (raw.acceptOthers !== undefined && raw.acceptOthers !== null && typeof raw.acceptOthers !== "boolean") {
    throw new Error("backup.acceptOthers must be a boolean");
  }
  if (raw.uploadMbps !== undefined && raw.uploadMbps !== null && !isMbps(raw.uploadMbps)) {
    throw new Error("backup.uploadMbps must be a non-negative number (0: no limit)");
  }
  if (raw.evictArchivedAfterDays !== undefined && raw.evictArchivedAfterDays !== null && !isEvictDays(raw.evictArchivedAfterDays)) {
    throw new Error(`backup.evictArchivedAfterDays ${EVICT_DAYS_ERROR}`);
  }
  if (raw.s3 !== undefined && raw.s3 !== null) {
    if (!Array.isArray(raw.s3)) throw new Error("backup.s3 must be an array");
    const seen = new Set<string>();
    for (let i = 0; i < raw.s3.length; i++) {
      if (isObject(raw.s3[i]) && isOtherKind(raw.s3[i])) continue;
      const t = normalizeS3Target(raw.s3[i], i);
      if (seen.has(t.id)) throw new Error(`backup.s3: duplicate target id ${t.id}`);
      seen.add(t.id);
    }
  }
}

/// Reads and normalizes `backup` and `workspaceBackups` from a raw config object (tolerating absent or partial fields
/// safely). `home`: the station's home workspace, whose a target of `backup.s3` is until it is written down.
export function readBackupConfig(rawConfig: unknown, home: string | null = null): NormalizedBackupConfig {
  const b = isObject(rawConfig) && isObject(rawConfig.backup) ? rawConfig.backup : {};
  const own = workspaceBackupsOf(rawConfig);
  const isAuto = b.stations === "auto";
  const isManual = !isAuto;
  const stations = Array.isArray(b.stations)
    ? [...new Set((b.stations as unknown[]).filter((s): s is string => typeof s === "string" && STATION.test(s)))]
    : [];
  const acceptOthers = b.acceptOthers === true;
  const s3: NormalizedS3Target[] = [];
  const seen = new Set<string>();
  const read = (list: unknown, whose: (id: string) => string | null, legacy: boolean): KeptTarget[] => {
    const unread: KeptTarget[] = [];
    if (!Array.isArray(list)) return unread;
    for (let i = 0; i < list.length; i++) {
      try {
        const t = normalizeS3Target(list[i], i);
        if (!seen.has(t.id)) {
          seen.add(t.id);
          s3.push({ ...t, ws: whose(t.id), legacy });
        }
      } catch {
        // Neither read nor lost: a save writes it back.
        unread.push(list[i] as KeptTarget);
      }
    }
    return unread;
  };
  const unread = read(b.s3, (id) => ownerIn(own, id) ?? home, true);
  const unreadOwn: Record<string, KeptTarget[]> = {};
  for (const [ws, list] of Object.entries(isObject(own.s3) ? own.s3 : {})) {
    if (!WORKSPACE.test(ws)) continue;
    const left = read(list, () => ws, false);
    if (left.length > 0) unreadOwn[ws] = left;
  }
  const uploadMbps = isMbps(b.uploadMbps) ? b.uploadMbps : DEFAULT_UPLOAD_MBPS;
  const evictArchivedAfterDays = isEvictDays(b.evictArchivedAfterDays) ? b.evictArchivedAfterDays : DEFAULT_EVICT_ARCHIVED_AFTER_DAYS;
  return { includeAttachments: b.includeAttachments !== false, includeTranscripts: b.includeTranscripts === true, mode: isManual ? "manual" : "auto", stations, acceptOthers, stationsSet: isAuto || Array.isArray(b.stations), acceptOthersSet: typeof b.acceptOthers === "boolean", s3, unread, unreadOwn, uploadMbps, evictArchivedAfterDays };
}

/// config.json's `workspaceBackups` as it is there (an object, its parts not checked).
export function workspaceBackupsOf(rawConfig: unknown): Record<string, unknown> {
  return isObject(rawConfig) && isObject(rawConfig.workspaceBackups) ? rawConfig.workspaceBackups : {};
}

const ownerIn = (own: Record<string, unknown>, id: string): string | null => {
  const ws = isObject(own.owners) ? own.owners[id] : undefined;
  return typeof ws === "string" && WORKSPACE.test(ws) ? ws : null;
};

/// The ids of `backup.s3`'s entries whose workspace is not written down yet, those this build does not read too.
export function unownedTargets(rawConfig: unknown): string[] {
  const b = isObject(rawConfig) && isObject(rawConfig.backup) ? rawConfig.backup : {};
  const own = workspaceBackupsOf(rawConfig);
  const ids = (Array.isArray(b.s3) ? b.s3 : []).map((t) => (isObject(t) && typeof t.id === "string" && S3_ID.test(t.id) ? t.id : ""));
  return [...new Set(ids)].filter((id) => id !== "" && ownerIn(own, id) === null);
}

/// Writes `home` down as the workspace of each `unownedTargets`.
export function ownTargets(rawConfig: Record<string, unknown>, home: string): void {
  const ids = unownedTargets(rawConfig);
  if (ids.length === 0) return;
  const own = workspaceBackupsOf(rawConfig);
  rawConfig.workspaceBackups = { ...own, owners: { ...(isObject(own.owners) ? own.owners : {}), ...Object.fromEntries(ids.map((id) => [id, home])) } };
}

/// Since when `ws`'s chats stopped going to another workspace's target (`WorkspaceBackups.stopped`).
export function stoppedAt(rawConfig: unknown, ws: string): number | null {
  const all = workspaceBackupsOf(rawConfig).stopped;
  const at = isObject(all) && isObject(all[ws]) ? (all[ws] as Record<string, unknown>).at : null;
  return typeof at === "number" && Number.isFinite(at) ? at : null;
}

/// What `settleBackups` asks of the station.
export type BackupStanding = {
  /// Its home workspace, and all it is in, those it takes no members of now too (cloud/state.ts `joinedWorkspaces`).
  home: string;
  joined: readonly string[];
  now: number;
  /// The workspaces whose chats it wrote to a target.
  wrote: (t: NormalizedS3Target) => readonly string[];
  /// Whether anything of a workspace it is not in is still here (store `cloudHasOf`).
  holds: (ws: string) => boolean;
  /// Whether something of another workspace is still in a target, here whole or not: until its deletion went through
  /// there, nothing else can read or delete it (store `cloudLeftThere`; `othersHeld` counts only what is nowhere else).
  owed: (t: NormalizedS3Target) => boolean;
};

/// Writes down whose each target of `backup.s3` is, since when a workspace's chats stopped going to one that is not
/// its own, and lets go of the targets, their keys with them, of a workspace this station left once nothing of it is
/// here any more and nothing of others is left in them. Whether anything changed.
export function settleBackups(raw: Record<string, unknown>, s: BackupStanding): boolean {
  const before = JSON.stringify([raw.backup, raw.workspaceBackups]);
  ownTargets(raw, s.home);
  const { s3, unreadOwn } = readBackupConfig(raw, s.home);
  const own = { ...workspaceBackupsOf(raw) } as Record<string, unknown>;
  const part = (key: string) => ({ ...(isObject(own[key]) ? own[key] : {}) }) as Record<string, unknown>;
  const stopped = part("stopped");
  for (const ws of s.joined) {
    if (stoppedAt(raw, ws) !== null || s3.some((t) => takesWs(t, ws))) continue;
    if (s3.some((t) => t.legacy && t.ws !== null && s.wrote(t).includes(ws))) stopped[ws] = { at: s.now };
  }
  const left = new Set([...s3.map((t) => t.ws), ...Object.keys(unreadOwn ?? {}), ...Object.keys(stopped)].filter((ws): ws is string => ws !== null && !s.joined.includes(ws)));
  const theirs = part("s3");
  const owners = part("owners");
  for (const ws of left) {
    if (s.holds(ws)) continue;
    delete theirs[ws];
    delete stopped[ws];
    const gone = new Set(s3.filter((t) => t.legacy && t.ws === ws && !s.owed(t)).map((t) => t.id));
    if (gone.size === 0) continue;
    for (const id of gone) delete owners[id];
    const b = raw.backup as Record<string, unknown>;
    raw.backup = { ...b, s3: (b.s3 as unknown[]).filter((t) => !(isObject(t) && !isOtherKind(t) && gone.has(String(t.id)))) };
  }
  for (const [key, value] of Object.entries({ stopped, s3: theirs, owners })) {
    if (Object.keys(value).length > 0) own[key] = value;
    else delete own[key];
  }
  if (Object.keys(own).length > 0) raw.workspaceBackups = own;
  else delete raw.workspaceBackups;
  return JSON.stringify([raw.backup, raw.workspaceBackups]) !== before;
}

function checkContent(raw: Record<string, unknown>): void {
  for (const key of ["includeAttachments", "includeTranscripts"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new Error(`backup.${key} must be a boolean`);
  }
}

/// Applies workspace `ws`'s `PUT /copies/settings` payload onto the existing config: `input.s3` is that workspace's targets
/// alone, every other's written back as it is. A new one goes with the workspace's own, one of `backup.s3` stays there.
/// Existing S3 entries whose `secretAccessKey` or `encryptionKey` is omitted/empty preserve their stored secret.
/// Newly created S3 entries with no `encryptionKey` get a CSPRNG 32-byte key returned once in `generatedKeys`.
export function applyBackupUpdate(
  existingRawConfig: unknown,
  input: unknown,
  ws: string | null,
  home: string | null,
): { backup: BackupConfig; workspaceBackups?: WorkspaceBackups; generatedKeys: Record<string, string> } {
  if (!isObject(input)) throw new Error("request body must be an object");
  checkContent(input);
  const cur = readBackupConfig(existingRawConfig, home);
  const mine = cur.s3.filter((t) => takesWs(t, ws));
  const others = cur.s3.filter((t) => !takesWs(t, ws));
  const existingS3 = new Map(mine.map((t) => [t.id, t]));
  const kept = [...(cur.unread ?? []), ...Object.values(cur.unreadOwn ?? {}).flat()];
  const taken = new Set<unknown>([...others.map((t) => t.id), ...kept.map((t) => (isObject(t) ? (t as Record<string, unknown>).id : undefined))]);

  let mode: "auto" | "manual" = cur.mode;
  let stations: string[] = cur.stations;
  if (input.mode !== undefined) {
    if (input.mode !== "auto" && input.mode !== "manual") throw new Error("mode must be \"auto\" or \"manual\"");
    mode = input.mode;
  }
  if (input.stations !== undefined) {
    if (!Array.isArray(input.stations)) throw new Error("stations must be an array of station ids");
    for (const s of input.stations) {
      if (typeof s !== "string" || !STATION.test(s)) throw new Error(`invalid station id: ${String(s)}`);
    }
    stations = [...new Set(input.stations as string[])];
    if (input.mode === undefined) mode = "manual";
  }

  let acceptOthers = cur.acceptOthers;
  if (input.acceptOthers !== undefined) {
    if (typeof input.acceptOthers !== "boolean") throw new Error("acceptOthers must be a boolean");
    acceptOthers = input.acceptOthers;
  }

  let uploadMbps = cur.uploadMbps ?? DEFAULT_UPLOAD_MBPS;
  if (input.uploadMbps !== undefined) {
    if (!isMbps(input.uploadMbps)) throw new Error("uploadMbps must be a non-negative number (0: no limit)");
    uploadMbps = input.uploadMbps;
  }

  let evictArchivedAfterDays = cur.evictArchivedAfterDays ?? DEFAULT_EVICT_ARCHIVED_AFTER_DAYS;
  if (input.evictArchivedAfterDays !== undefined) {
    if (!isEvictDays(input.evictArchivedAfterDays)) throw new Error(`evictArchivedAfterDays ${EVICT_DAYS_ERROR}`);
    evictArchivedAfterDays = input.evictArchivedAfterDays;
  }

  const generatedKeys: Record<string, string> = {};
  let s3: NormalizedS3Target[] = mine;
  if (input.s3 !== undefined) {
    if (!Array.isArray(input.s3)) throw new Error("s3 must be an array");
    const nextS3: NormalizedS3Target[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < input.s3.length; i++) {
      const item = input.s3[i];
      if (!isObject(item)) throw new Error(`s3[${i}] must be an object`);
      let id = typeof item.id === "string" ? item.id.trim() : "";
      if (id === "") {
        do {
          id = randomBytes(4).toString("hex");
        } while (seen.has(id) || existingS3.has(id) || taken.has(id));
      } else if (!S3_ID.test(id)) {
        throw new Error(`s3[${i}].id must match /^[a-z0-9_-]{1,32}$/`);
      }
      if (seen.has(id) || taken.has(id)) throw new Error(`duplicate s3 target id: ${id}`);
      seen.add(id);

      const prev = existingS3.get(id);
      const signer = keptSigner(prev, item.endpoint);
      const rawAccessKey = typeof item.accessKeyId === "string" ? item.accessKeyId.trim() : "";
      const accessKeyId = rawAccessKey !== "" ? rawAccessKey : (signer?.accessKeyId ?? "");

      const rawSecret = typeof item.secretAccessKey === "string" ? item.secretAccessKey : "";
      const secretAccessKey = rawSecret !== "" ? rawSecret : (signer?.secretAccessKey ?? "");

      const rawKey = typeof item.encryptionKey === "string" ? item.encryptionKey.trim() : "";
      let encryptionKey = rawKey !== "" ? rawKey : (prev?.encryptionKey ?? "");
      if (encryptionKey === "" && prev === undefined) {
        encryptionKey = randomBytes(32).toString("hex");
        generatedKeys[id] = encryptionKey;
      }

      const normalized = normalizeS3Target(
        {
          id,
          name: item.name,
          endpoint: item.endpoint,
          region: item.region,
          bucket: item.bucket,
          prefix: item.prefix,
          forcePathStyle: item.forcePathStyle,
          accessKeyId,
          secretAccessKey,
          encryptionKey,
          includeAttachments: item.includeAttachments === undefined ? prev?.includeAttachments : item.includeAttachments,
          includeTranscripts: item.includeTranscripts === undefined ? prev?.includeTranscripts : item.includeTranscripts,
        },
        i,
      );
      nextS3.push({ ...normalized, ws, legacy: prev?.legacy ?? false });
    }
    s3 = nextS3;
  }

  // (as they stood, one taken out leaving the rest in their order)
  const order = new Map(cur.s3.map((t, i) => [t.id, i]));
  const place = (id: string) => order.get(id) ?? order.size;
  const backup: BackupConfig = {
    ...((input.includeAttachments ?? cur.includeAttachments) === false ? { includeAttachments: false } : {}),
    ...((input.includeTranscripts ?? cur.includeTranscripts) === true ? { includeTranscripts: true } : {}),
    // (not set stays so: a save of anything else would turn copies off)
    ...(input.mode !== undefined || input.stations !== undefined || cur.stationsSet !== false ? { stations: mode === "manual" ? stations : "auto" as const } : {}),
    ...(input.acceptOthers !== undefined || cur.acceptOthersSet !== false ? { acceptOthers } : {}),
    s3: [...targetsRaw([...others, ...s3].filter((t) => t.legacy).sort((a, b) => place(a.id) - place(b.id))), ...(cur.unread ?? [])],
    ...(uploadMbps !== DEFAULT_UPLOAD_MBPS ? { uploadMbps } : {}),
    ...(evictArchivedAfterDays !== DEFAULT_EVICT_ARCHIVED_AFTER_DAYS ? { evictArchivedAfterDays } : {}),
  };
  const was = workspaceBackupsOf(existingRawConfig) as WorkspaceBackups;
  const owners = { ...(isObject(was.owners) ? was.owners : {}) } as Record<string, string>;
  for (const t of [...others, ...s3]) if (t.legacy && t.ws !== null) owners[t.id] = t.ws;
  for (const t of mine) if (t.legacy && !s3.some((n) => n.id === t.id)) delete owners[t.id];
  const own = { ...(isObject(was.s3) ? was.s3 : {}) } as NonNullable<WorkspaceBackups["s3"]>;
  if (ws !== null) {
    const list = [...targetsRaw(s3.filter((t) => !t.legacy)), ...(cur.unreadOwn?.[ws] ?? [])];
    if (list.length > 0) own[ws] = list;
    else delete own[ws];
  }
  const { owners: _owners, s3: _s3, ...rest } = was;
  const workspaceBackups: WorkspaceBackups = {
    ...rest,
    ...(Object.keys(owners).length > 0 ? { owners } : {}),
    ...(Object.keys(own).length > 0 ? { s3: own } : {}),
  };
  return { backup, ...(Object.keys(workspaceBackups).length > 0 ? { workspaceBackups } : {}), generatedKeys };
}

/// What a saved target signs with, kept for one given without it only while it goes to the same endpoint: another one
/// would be sent a signature made with a secret its giver may never have seen.
export function keptSigner(prev: NormalizedS3Target | undefined, endpoint: unknown): NormalizedS3Target | undefined {
  try {
    return prev !== undefined && validateEndpoint(endpoint) === prev.endpoint ? prev : undefined;
  } catch {
    return undefined;
  }
}

const targetsRaw = (list: readonly NormalizedS3Target[]): S3TargetConfig[] =>
  list.map(({ includeAttachments, ws: _ws, legacy: _legacy, ...target }) => includeAttachments === false ? { ...target, includeAttachments } : target);

// Keep the order and field hashes in sync with the Pion station. Only the final hash goes to the client.
export function s3ConfigVersion(targets: readonly NormalizedS3Target[]): string {
  const h = (s: string) => createHash("sha256").update(s).digest("hex");
  const scope = (t: NormalizedS3Target) => h([t.endpoint, t.bucket, t.prefix, t.encryptionKey].join("\n"));
  const rows = targets.map(t => [
    h(t.id), h(t.name), scope(t), h(t.region), t.forcePathStyle ? "1" : "0", t.includeTranscripts ? "1" : "0",
    h(t.accessKeyId), h(t.secretAccessKey), ...(t.includeAttachments === false ? ["no-attachments"] : []),
  ].join("\t") + "\n");
  return h("s3-version:v1\n" + rows.join(""));
}

/// Builds workspace `ws`'s sanitized view (its own targets; `held`: `S3TargetView.othersHeld`) for `overview.copies.backup` and `GET /copies/settings`.
export function buildBackupView(
  config: NormalizedBackupConfig,
  peers: BackupPeerView[],
  s3Status: (id: string) => S3TargetStatus,
  ws: string | null,
  held?: (t: NormalizedS3Target) => number,
): BackupView {
  const mine = config.s3.filter((t) => takesWs(t, ws));
  return {
    includeAttachments: config.includeAttachments !== false,
    includeTranscripts: config.includeTranscripts === true,
    mode: config.mode,
    stations: config.mode === "manual" ? [...config.stations] : [],
    acceptOthers: config.acceptOthers,
    peers,
    uploadMbps: config.uploadMbps ?? DEFAULT_UPLOAD_MBPS,
    evictArchivedAfterDays: config.evictArchivedAfterDays ?? DEFAULT_EVICT_ARCHIVED_AFTER_DAYS,
    s3Version: s3ConfigVersion(mine),
    s3: mine.map((t) => {
      const st = s3Status(t.id);
      const others = t.legacy ? held?.(t) ?? 0 : 0;
      return {
        id: t.id,
        name: t.name,
        endpoint: t.endpoint,
        region: t.region,
        bucket: t.bucket,
        prefix: t.prefix,
        forcePathStyle: t.forcePathStyle,
        accessKeyMask: maskValue(t.accessKeyId),
        keyFingerprint: keyFingerprint(t.encryptionKey),
        includeAttachments: t.includeAttachments !== false,
        includeTranscripts: t.includeTranscripts,
        ...(others > 0 ? { othersHeld: others } : {}),
        to: st.to,
        at: st.at,
        error: st.error,
        reason: st.reason,
      };
    }),
  };
}

/// The targets of `before` that `after` removes or points elsewhere (another endpoint, bucket, prefix or key): what a
/// conversation let go to them could no longer be read back from.
export function targetsMoved(before: NormalizedBackupConfig, after: Pick<NormalizedBackupConfig, "s3">): string[] {
  const now = new Map(after.s3.map((t) => [t.id, t]));
  return before.s3.filter((t) => {
    const n = now.get(t.id);
    return n === undefined || n.endpoint !== t.endpoint || n.bucket !== t.bucket || n.prefix !== t.prefix || n.encryptionKey !== t.encryptionKey;
  }).map((t) => t.id);
}
