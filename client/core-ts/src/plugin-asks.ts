// An agent's ask to install a plugin (or to have one approved again) as this device checks and answers it, apart from
// the station that keeps it (pion/station-host host_plugins `asks.pion`): the ask's row read of `GET /plugins/asks`, a
// module read a piece at a time and the registry an owner's device makes of it, each step 1:1 with the Pion core's
// `cc_plugin_asks.pion` and the bytes it signs `pion/plugin_registry`'s (`approval.pion` `install_payload`,
// `install_entry`), held to them by `pion/client-core/scripts/gen-plugins-parity.mjs`.
//
// Nothing a station says of a plugin is taken for what it may do: the row only names what was asked (ids, hashes,
// sizes), every byte is read here and hashed against it, and the manifest must name the same plugin, version and
// module. What it may do is the manifest's, which the app works out from the text this device read (`plugin_proto`
// `permissions`, `classify_tier`), never a word of the station's; the station checks the entry against its manifest
// again (`entry_static`) as it takes it.
import { type InstalledPlugin, type PluginRegistry, MAX_EPOCH, MAX_PLUGINS, isPluginId, isSemver } from "./plugin-registry.ts";
import { fromUtf8, hex, sha256, utf8 } from "./util.ts";
import { ed25519StrictOk } from "./vault/verified.ts";

/// The tag an owner device signs an install under (`approval.pion` `INSTALL_TAG`).
export const INSTALL_TAG = "monoid-plugin-install/1";
/// A module's pieces: exactly `MAX_CHUNK` bytes but the last, `MAX_PIECES` at most (`sync.pion`); a module of
/// `MAX_MODULE_BYTES` at most (`registry.pion` `MAX_WASM_BYTES`), a manifest of `MAX_MANIFEST_BYTES` (`asks.pion`).
export const MAX_CHUNK = 262144;
export const MAX_PIECES = 16;
export const MAX_MODULE_BYTES = 4194304;
export const MAX_MANIFEST_BYTES = 65536;
/// Most bytes of the grants an approval names.
export const MAX_GRANTS_BYTES = 65536;
export const TIERS = ["Tier0Ephemeral", "Tier1PureWorkspace", "Tier2Networked", "Tier3Privileged"];

/// A pending ask as its station's row says it (`GET /plugins/asks`).
export type AskRow = {
  readonly id: string;
  readonly kind: "install" | "reapprove";
  readonly pluginId: string;
  readonly version: string;
  readonly manifestSha256: string;
  readonly wasmSha256: string;
  readonly wasmSize: number;
  readonly reason: string;
  readonly expiresAt: number;
  readonly expectedEpoch: number;
};

const HEX64 = /^[0-9a-f]{64}$/;

/// `pa_` and 32 lowercase hex digits (`asks.pion` `is_ask_id`).
export const isAskId = (id: string): boolean => /^pa_[0-9a-f]{32}$/.test(id);

const nat = (v: unknown, most: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= most;

/// Pending ask `id` of workspace `ws` in a station's answer to `GET /plugins/asks`: null where it lists none such (an
/// ask gone), `bad` where its row names nothing this device can check (an id, a hash, a size no ask has).
export function askRowOf(answer: unknown, ws: string, id: string): AskRow | null | "bad" {
  if (typeof answer !== "object" || answer === null || (answer as { workspace?: unknown }).workspace !== ws) return null;
  const asks = (answer as { asks?: unknown }).asks;
  if (!Array.isArray(asks)) return null;
  for (const a of asks.slice(0, 64)) {
    if (typeof a !== "object" || a === null) continue;
    const o = a as Record<string, unknown>;
    if (o.id !== id || o.ws !== ws || o.status !== "pending") continue;
    const kind = o.kind;
    if ((kind !== "install" && kind !== "reapprove") || typeof o.pluginId !== "string" || !isPluginId(o.pluginId) || typeof o.version !== "string" || !isSemver(o.version)) return "bad";
    if (typeof o.manifestSha256 !== "string" || !HEX64.test(o.manifestSha256) || typeof o.wasmSha256 !== "string" || !HEX64.test(o.wasmSha256)) return "bad";
    if (!nat(o.wasmSize, MAX_MODULE_BYTES) || o.wasmSize === 0 || !nat(o.expectedEpoch, MAX_EPOCH) || !nat(o.expiresAt, MAX_EPOCH)) return "bad";
    return {
      id, kind, pluginId: o.pluginId, version: o.version, manifestSha256: o.manifestSha256, wasmSha256: o.wasmSha256, wasmSize: o.wasmSize,
      reason: typeof o.reason === "string" ? o.reason : "", expiresAt: o.expiresAt, expectedEpoch: o.expectedEpoch,
    };
  }
  return null;
}

/// The length of the piece at `offset` of a module of `size` bytes (`sync.pion` `piece_length`); 0 where none starts
/// there.
export function pieceLength(size: number, offset: number): number {
  if (offset < 0 || offset >= size || offset % MAX_CHUNK !== 0) return 0;
  return Math.min(MAX_CHUNK, size - offset);
}

/// Whether a piece read at `offset` of a module of `size` bytes is one: the station's `stillfail-total` the size it
/// was asked of, and the piece exactly as long as it is there.
export const pieceOk = (size: number, offset: number, total: number | null, got: number): boolean =>
  size > 0 && size <= MAX_MODULE_BYTES && offset < MAX_PIECES * MAX_CHUNK && total === size && got > 0 && got === pieceLength(size, offset);

/// What a manifest's text says it installs: its plugin's id, its version and its module's SHA-256; null where it
/// says none of them (no JSON object, a field of another kind).
export function manifestSays(text: string): { id: string; version: string; wasmSha256: string } | null {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  const wasm = o.wasm;
  const sha = typeof wasm === "object" && wasm !== null && !Array.isArray(wasm) ? (wasm as Record<string, unknown>).sha256 : undefined;
  return typeof o.id === "string" && typeof o.version === "string" && typeof sha === "string" ? { id: o.id, version: o.version, wasmSha256: sha } : null;
}

/// A manifest's bytes as text where they are well-formed UTF-8 of `MAX_MANIFEST_BYTES` at most; null otherwise.
export function manifestText(bytes: Uint8Array): string | null {
  if (bytes.length === 0 || bytes.length > MAX_MANIFEST_BYTES) return null;
  const text = fromUtf8(bytes);
  const back = utf8(text);
  if (back.length !== bytes.length) return null;
  for (let i = 0; i < back.length; i++) if (back[i] !== bytes[i]) return null;
  return text;
}

/// Whether the manifest's bytes are what ask `row` names: its hash, and the plugin, version and module it installs.
export function manifestIsAsked(row: AskRow, bytes: Uint8Array): string | null {
  const text = manifestText(bytes);
  if (text === null || hex(sha256(bytes)) !== row.manifestSha256) return null;
  const says = manifestSays(text);
  return says !== null && says.id === row.pluginId && says.version === row.version && says.wasmSha256 === row.wasmSha256 ? text : null;
}

/// What an owner device signs to approve an install (`approval.pion` `install_payload`): the tag and the fields, NUL
/// between them.
export function installPayload(ws: string, id: string, version: string, manifestSha: string, wasmSha: string, grantedCaps: string): Uint8Array {
  return utf8([INSTALL_TAG, ws, id, version, manifestSha, wasmSha, grantedCaps].join("\u0000"));
}

/// What a person approves of an ask: the grants (the manifest's canonical text of them, as the app worked them out)
/// and, for an install, the plugin's tier.
export type Approval = { readonly grantedCaps: string; readonly tier: string | null };

/// Whether `caps` can be a registry's grants: a JSON array's text of `MAX_GRANTS_BYTES` at most with no NUL (the
/// station holds them to the manifest: `grants_within`).
export function grantsOk(caps: string): boolean {
  if (caps.length === 0 || caps.includes("\u0000") || utf8(caps).length > MAX_GRANTS_BYTES) return false;
  try {
    return Array.isArray(JSON.parse(caps));
  } catch {
    return false;
  }
}

/// The extension points a manifest may contribute and what each names, as this core knows them (`plugin_proto`
/// `manifest.pion`: `contributes`' keys, `VIEW_SLOTS`, `HOOK_EVENTS`, `PROVIDER_KINDS`).
const POINTS = ["sched", "views", "tools", "connect", "hooks", "provider"];
const VIEW_SLOTS = ["message_card", "sidebar_applet", "settings_panel", "main_page"];
const HOOK_EVENTS = ["chat.created", "chat.state_changed", "turn.started", "turn.completed", "job.ended", "card.answered"];
const PROVIDER_KINDS = ["credentials", "signal"];
/// A manifest's keys, its capabilities' and what `workspaceRead` names, as this core knows them (`manifest.pion`).
const MANIFEST_KEYS = ["schema", "id", "version", "name", "summary", "abi", "wasm", "contributes", "capabilities", "limits", "apiVersions"];
const CAPABILITY_KEYS = ["http", "ws", "kv", "secrets", "workspaceRead", "schedSignal", "identityClaim", "uiServices", "uiFiles"];
const UI_SERVICE_KEYS = ["station", "jobName"];
const UI_FILE_KEYS = ["station", "root", "path"];
const UI_FILE_EXTS = [".html", ".htm", ".md", ".markdown", ".mbui"];
const WORKSPACE_READ = ["projects", "chats.meta", "members.public", "stations.meta"];
/// The ABI every plugin of schema 1 speaks (`manifest.pion` `ABI_V1`).
const ABI_V1 = "monoid-plugin-v1";
/// The keys of what a manifest's parts hold, as this core knows them (`manifest.pion` `parse_wasm`, `parse_net`,
/// `parse_capabilities`, `parse_limits`), and the most a plugin's store may hold (`MAX_KV_BYTES`).
const WASM_KEYS = ["file", "sha256", "profile"];
const NET_KEYS = ["outbound", "allowPrivateIp"];
const KV_KEYS = ["scope", "maxBytes"];
const SECRET_KEYS = ["key", "label", "mode", "inject"];
const INJECT_KEYS = ["hosts", "header", "prefix"];
const LIMIT_KEYS = ["maxMemoryPages", "fuelPerCall", "maxAsyncSteps", "maxConcurrentOps"];
const MAX_KV_BYTES = 16777216;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/// Whether `v` is absent, or an object of `keys` alone.
const keysIn = (v: unknown, keys: string[]): boolean => v === undefined || (isObj(v) && Object.keys(v).every((k) => keys.includes(k)));

function isPrintableText(s: string, maxBytes: number): boolean {
  if (s.length === 0 || utf8(s).length > maxBytes) return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

function isValidUiStation(s: unknown): s is string {
  return typeof s === "string" && isPrintableText(s, 128) && !s.includes("/") && !s.includes("\\");
}

function isValidUiRoot(s: unknown): s is string {
  return typeof s === "string" && isPrintableText(s, 64) && !s.includes("/") && !s.includes("\\") && s !== "." && s !== "..";
}

function isValidUiFilePath(s: unknown): s is string {
  if (typeof s !== "string" || !isPrintableText(s, 256)) return false;
  if (s.startsWith("/") || s.endsWith("/") || s.includes("\\")) return false;
  for (const seg of s.split("/")) if (seg.length === 0 || seg === "." || seg === "..") return false;
  const low = s.toLowerCase();
  return UI_FILE_EXTS.some((ext) => low.endsWith(ext) && low.length > ext.length);
}

// Whether capabilities `caps` name only what this core knows, each part with the keys and values it takes.
function knowsCapabilities(caps: Record<string, unknown>, hasMainPage: boolean): boolean {
  if (!keysIn(caps, CAPABILITY_KEYS) || !keysIn(caps.http, NET_KEYS) || !keysIn(caps.ws, NET_KEYS) || !keysIn(caps.kv, KV_KEYS)) return false;
  if (isObj(caps.kv) && (!["station", "workspace"].includes(caps.kv.scope as string) || !Number.isInteger(caps.kv.maxBytes) || (caps.kv.maxBytes as number) <= 0 || (caps.kv.maxBytes as number) > MAX_KV_BYTES)) return false;
  if (caps.secrets !== undefined && (!Array.isArray(caps.secrets) || !caps.secrets.every((s) => keysIn(s, SECRET_KEYS) && isObj(s) && (s.mode === undefined || s.mode === "inject" || s.mode === "raw") && keysIn(s.inject, INJECT_KEYS)))) return false;
  if (!keysIn(caps.schedSignal, ["taintPrefix"]) || (isObj(caps.schedSignal) && typeof caps.schedSignal.taintPrefix !== "string")) return false;
  if (caps.identityClaim !== undefined && typeof caps.identityClaim !== "boolean") return false;
  if (caps.uiServices !== undefined) {
    if (!Array.isArray(caps.uiServices) || caps.uiServices.length > 8) return false;
    if (caps.uiServices.length > 0 && !hasMainPage) return false;
    const seen = new Set<string>();
    for (const s of caps.uiServices) {
      if (!isObj(s) || !keysIn(s, UI_SERVICE_KEYS) || !isValidUiStation(s.station) || typeof s.jobName !== "string" || !isPrintableText(s.jobName, 128)) return false;
      const k = `${s.station}\u0000${s.jobName}`;
      if (seen.has(k)) return false;
      seen.add(k);
    }
  }
  if (caps.uiFiles !== undefined) {
    if (!Array.isArray(caps.uiFiles) || caps.uiFiles.length > 8) return false;
    if (caps.uiFiles.length > 0 && !hasMainPage) return false;
    const seen = new Set<string>();
    for (const f of caps.uiFiles) {
      if (!isObj(f) || !keysIn(f, UI_FILE_KEYS) || !isValidUiStation(f.station) || !isValidUiRoot(f.root) || !isValidUiFilePath(f.path)) return false;
      const k = `${f.station}\u0000${f.root}\u0000${f.path}`;
      if (seen.has(k)) return false;
      seen.add(k);
    }
  }
  return caps.workspaceRead === undefined || (Array.isArray(caps.workspaceRead) && caps.workspaceRead.every((w) => typeof w === "string" && WORKSPACE_READ.includes(w)));
}

/// Whether manifest `text` contributes only what this core knows (`unknown_points` empty in the Pion core's reading); a
/// manifest it cannot read, of a schema or ABI other than this core's, or naming a key or capability it does not know,
/// is none.
export function knowsEveryPoint(text: string): boolean {
  let m: unknown;
  try {
    m = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isObj(m) || m.schema !== 1 || m.abi !== ABI_V1 || !Object.keys(m).every((k) => MANIFEST_KEYS.includes(k)) || !isObj(m.contributes)) return false;
  if (!keysIn(m.wasm, WASM_KEYS) || !keysIn(m.limits, LIMIT_KEYS)) return false;
  const c = m.contributes;
  if (!Object.keys(c).every((k) => POINTS.includes(k))) return false;
  if (c.views !== undefined && (!Array.isArray(c.views) || !c.views.every((v) => isObj(v) && typeof v.slot === "string" && VIEW_SLOTS.includes(v.slot)))) return false;
  const hasMainPage = Array.isArray(c.views) && c.views.some((v) => isObj(v) && v.slot === "main_page");
  if (m.capabilities !== undefined && (!isObj(m.capabilities) || !knowsCapabilities(m.capabilities, hasMainPage))) return false;
  if (c.hooks !== undefined && (!isObj(c.hooks) || !Array.isArray(c.hooks.events) || !c.hooks.events.every((e) => typeof e === "string" && HOOK_EVENTS.includes(e)))) return false;
  if (c.provider !== undefined && (!isObj(c.provider) || typeof c.provider.kind !== "string" || !PROVIDER_KINDS.includes(c.provider.kind))) return false;
  return true;
}

/// The registry an approved ask makes of `reg` (`install_entry`): the plugin's entry (a new one, or the installed one
/// approved again) one epoch on, made of the manifest's text read here and of the module's size, `by` its installer,
/// its approval and the head left to be signed. Why not: `plugin_stale` where the registry is at its last epoch, holds
/// no such plugin to approve again or another one than the ask names, or holds 128 others; `plugin_grants` where the
/// approval names grants or a tier no registry holds (or, approving one again, other grants than it has, or of a
/// manifest naming an extension point this core does not know: what a newer host granted of it cannot be shown here).
export function approvedRegistry(reg: PluginRegistry, row: AskRow, manifest: string, approval: Approval, by: string): PluginRegistry | "plugin_stale" | "plugin_grants" {
  if (reg.epoch >= MAX_EPOCH) return "plugin_stale";
  const old = reg.entries.find((e) => e.id === row.pluginId);
  const epoch = reg.epoch + 1;
  let entry: InstalledPlugin;
  if (row.kind === "reapprove") {
    if (old === undefined || old.manifest_sha256 !== row.manifestSha256 || old.wasm_sha256 !== row.wasmSha256 || old.version !== row.version || old.wasm_size !== row.wasmSize) return "plugin_stale";
    if (approval.grantedCaps !== old.granted_caps || !knowsEveryPoint(old.manifest_json)) return "plugin_grants";
    entry = { ...old, installed_by: by, installed_epoch: epoch, approval_sig: null };
  } else {
    if (!grantsOk(approval.grantedCaps) || approval.tier === null || !TIERS.includes(approval.tier)) return "plugin_grants";
    entry = {
      id: row.pluginId, version: row.version, enabled: true, manifest_json: manifest, manifest_sha256: row.manifestSha256, wasm_sha256: row.wasmSha256,
      wasm_size: row.wasmSize, tier: approval.tier, granted_caps: approval.grantedCaps, installed_by: by, installed_epoch: epoch, approval_sig: null,
    };
  }
  const rest = reg.entries.filter((e) => e.id !== row.pluginId);
  if (rest.length >= MAX_PLUGINS) return "plugin_stale";
  const entries = [...rest, entry].sort((a, b) => (bytewiseBefore(a.id, b.id) ? -1 : 1));
  return { ...reg, epoch, entries, head_sig: null };
}

const bytewiseBefore = (a: string, b: string): boolean => {
  const x = utf8(a);
  const y = utf8(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return x.length < y.length;
};

/// `reg` with plugin `id`'s approval signed (`sigHex` of `installPayload` by key `keyId` of member `sub`).
export function withApproval(reg: PluginRegistry, id: string, keyId: string, sub: string, sigHex: string): PluginRegistry {
  return { ...reg, entries: reg.entries.map((e) => (e.id === id ? { ...e, approval_sig: { key_id: keyId, signer_sub: sub, sig_hex: sigHex } } : e)) };
}

/// The install payload of plugin `id`'s entry in `reg` (`approval.pion` `entry_payload`); null where it has none.
export function entryPayload(reg: PluginRegistry, id: string): Uint8Array | null {
  const e = reg.entries.find((x) => x.id === id);
  return e === undefined ? null : installPayload(reg.workspace, e.id, e.version, e.manifest_sha256, e.wasm_sha256, e.granted_caps);
}

/// Whether `sigHex` is key `keyId`'s Ed25519 signature of `payload` (strict, as `approval.pion` `sig_valid`).
export function signedOk(payload: Uint8Array, keyId: string, sigHex: string): boolean {
  if (!/^ed25519:[0-9a-f]{64}$/.test(keyId) || !/^[0-9a-f]{128}$/.test(sigHex)) return false;
  const bytes = (h: string) => Uint8Array.from({ length: h.length / 2 }, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
  try {
    return ed25519StrictOk(bytes(sigHex), payload, bytes(keyId.slice(8)));
  } catch {
    return false;
  }
}
