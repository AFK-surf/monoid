// A workspace's installed plugins as a station keeps them (`registry.json`), as this device reads and changes them: the
// registry's one text, its body's hash and what an owner device signs as its head, each byte for byte as
// `pion/plugin_registry` makes them (`registry.pion` `canonical_json`, `body_sha256`; `approval.pion`
// `registry_head_payload`), which the station takes nothing but (`parse_registry` refuses any other spelling). The Pion
// core links that package itself; this one is held to it by the vectors `pion/client-core/scripts/gen-plugins-parity.mjs`
// writes, which the Pion core's own answers must match and `verify_registry` take.
//
// A station only ever serves a registry it parsed strictly, as its canonical text: what comes here is taken only where
// it is exactly that text again (`parseRegistry`), so a change made here keeps every entry as the station had it, byte
// for byte, and the station checks every rule of an entry again as it takes the change.
import { hex, sha256, utf8 } from "./util.ts";

/// The tag an owner device signs a registry's head under (`approval.pion` `REGISTRY_TAG`).
export const REGISTRY_TAG = "monoid.plugin.registry.v1";
/// Most plugins one registry holds, and most bytes of its text (`registry.pion` `MAX_PLUGINS`, `MAX_REGISTRY_BYTES`).
export const MAX_PLUGINS = 128;
export const MAX_REGISTRY_BYTES = 2097152;
/// Highest epoch (`registry.pion` `MAX_EPOCH`): a registry there takes no further change.
export const MAX_EPOCH = 9007199254740991;
const MAX_WASM_BYTES = 4194304;
const TIERS = ["Tier0Ephemeral", "Tier1PureWorkspace", "Tier2Networked", "Tier3Privileged"];

/// An owner device's Ed25519 signature (`OwnerApprovalSig`).
export type OwnerSig = { readonly key_id: string; readonly signer_sub: string; readonly sig_hex: string };

/// One installed plugin (`InstalledPlugin`), its fields as the registry's text has them.
export type InstalledPlugin = {
  readonly id: string;
  readonly version: string;
  readonly enabled: boolean;
  readonly manifest_json: string;
  readonly manifest_sha256: string;
  readonly wasm_sha256: string;
  readonly wasm_size: number;
  readonly tier: string;
  readonly granted_caps: string;
  readonly installed_by: string;
  readonly installed_epoch: number;
  readonly approval_sig: OwnerSig | null;
};

export type PluginRegistry = {
  readonly schema: number;
  readonly workspace: string;
  readonly epoch: number;
  readonly entries: readonly InstalledPlugin[];
  readonly head_sig: OwnerSig | null;
};

// ---- the one text ----

const HEX = "0123456789abcdef";

/// A string quoted as `plugin_proto`'s `write_json_str` quotes it: `"` `\` and the controls escaped (`\n` `\r` `\t`,
/// the rest and DEL as `\u00xx`), everything else as it is.
function quote(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 34) out += '\\"';
    else if (c === 92) out += "\\\\";
    else if (c === 10) out += "\\n";
    else if (c === 13) out += "\\r";
    else if (c === 9) out += "\\t";
    else if (c < 32 || c === 127) out += "\\u00" + HEX[c >> 4] + HEX[c & 15];
    else out += s[i];
  }
  return out + '"';
}

const sigText = (s: OwnerSig | null): string =>
  s === null ? "null" : `{"key_id":${quote(s.key_id)},"signer_sub":${quote(s.signer_sub)},"sig_hex":${quote(s.sig_hex)}}`;

function entryText(e: InstalledPlugin): string {
  return `{"id":${quote(e.id)},"version":${quote(e.version)},"enabled":${e.enabled ? "true" : "false"},"manifest_json":${quote(e.manifest_json)},` +
    `"manifest_sha256":${quote(e.manifest_sha256)},"wasm_sha256":${quote(e.wasm_sha256)},"wasm_size":${String(e.wasm_size)},"tier":${quote(e.tier)},` +
    `"granted_caps":${quote(e.granted_caps)},"installed_by":${quote(e.installed_by)},"installed_epoch":${String(e.installed_epoch)},` +
    `"approval_sig":${sigText(e.approval_sig)}}`;
}

/// Bytewise `a < b` of two ids (`registry.pion` `str_lt`).
const before = (a: string, b: string): boolean => {
  const x = utf8(a);
  const y = utf8(b);
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return x[i]! < y[i]!;
  return x.length < y.length;
};

function sorted(entries: readonly InstalledPlugin[]): InstalledPlugin[] {
  const out = entries.slice();
  // (insertion sort, as `sorted_entries`: at most MAX_PLUGINS entries)
  for (let i = 1; i < out.length; i++) {
    for (let j = i; j > 0 && before(out[j]!.id, out[j - 1]!.id); j--) {
      const t = out[j]!;
      out[j] = out[j - 1]!;
      out[j - 1] = t;
    }
  }
  return out;
}

const bodyFields = (reg: PluginRegistry): string =>
  `"schema":${String(reg.schema)},"workspace":${quote(reg.workspace)},"epoch":${String(reg.epoch)},"entries":[${sorted(reg.entries).map(entryText).join(",")}]`;

/// The registry's one text (`canonical_json`): entries by id, every field in its fixed order, compact, `head_sig` last.
export const canonicalJson = (reg: PluginRegistry): string => `{${bodyFields(reg)},"head_sig":${sigText(reg.head_sig)}}`;

/// SHA-256 of the body, the text without `head_sig` (`body_sha256`): what a head signature covers.
export const bodySha256 = (reg: PluginRegistry): string => hex(sha256(utf8(`{${bodyFields(reg)}}`)));

/// What an owner device signs as the registry's head (`registry_head_payload`): the tag, the workspace, the epoch and
/// the body's hash, NUL between them.
export function registryHeadPayload(reg: PluginRegistry): Uint8Array {
  return utf8(`${REGISTRY_TAG}\u0000${reg.workspace}\u0000${String(reg.epoch)}\u0000${bodySha256(reg)}`);
}

// ---- read back ----

const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
const isStr = (v: unknown): v is string => typeof v === "string";
const isNat = (v: unknown, most: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= most;

function sigOf(v: unknown): OwnerSig | null | undefined {
  if (v === null) return null;
  if (typeof v !== "object" || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (!isStr(o.key_id) || !isStr(o.signer_sub) || !isStr(o.sig_hex)) return undefined;
  if (!o.key_id.startsWith("ed25519:") || !HEX64.test(o.key_id.slice(8)) || !HEX128.test(o.sig_hex)) return undefined;
  return { key_id: o.key_id, signer_sub: o.signer_sub, sig_hex: o.sig_hex };
}

function entryOf(v: unknown, epoch: number): InstalledPlugin | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const sig = sigOf(o.approval_sig);
  if (
    !isStr(o.id) || !isStr(o.version) || typeof o.enabled !== "boolean" || !isStr(o.manifest_json) || !isStr(o.manifest_sha256) ||
    !HEX64.test(o.manifest_sha256) || !isStr(o.wasm_sha256) || !HEX64.test(o.wasm_sha256) || !isNat(o.wasm_size, MAX_WASM_BYTES) || o.wasm_size === 0 ||
    !isStr(o.tier) || !TIERS.includes(o.tier) || !isStr(o.granted_caps) || !isStr(o.installed_by) || !isNat(o.installed_epoch, epoch) || sig === undefined
  ) return null;
  return {
    id: o.id, version: o.version, enabled: o.enabled, manifest_json: o.manifest_json, manifest_sha256: o.manifest_sha256, wasm_sha256: o.wasm_sha256,
    wasm_size: o.wasm_size, tier: o.tier, granted_caps: o.granted_caps, installed_by: o.installed_by, installed_epoch: o.installed_epoch, approval_sig: sig,
  };
}

/// A registry's text read back, taken only where it is that registry's one text again (fields, order, spelling); null
/// for anything else.
export function parseRegistry(text: string): PluginRegistry | null {
  if (text.length > MAX_REGISTRY_BYTES || utf8(text).length > MAX_REGISTRY_BYTES) return null;
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof j !== "object" || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  if (o.schema !== 1 || !isStr(o.workspace) || !/^[A-Za-z0-9_-]{1,128}$/.test(o.workspace) || !isNat(o.epoch, MAX_EPOCH)) return null;
  if (!Array.isArray(o.entries) || o.entries.length > MAX_PLUGINS) return null;
  const entries: InstalledPlugin[] = [];
  for (const x of o.entries) {
    const e = entryOf(x, o.epoch);
    if (e === null || (entries.length > 0 && !before(entries[entries.length - 1]!.id, e.id))) return null;
    entries.push(e);
  }
  const head = sigOf(o.head_sig);
  if (head === undefined) return null;
  const reg: PluginRegistry = { schema: 1, workspace: o.workspace, epoch: o.epoch, entries, head_sig: head };
  return canonicalJson(reg) === text ? reg : null;
}

// ---- what a device changes ----

/// The registry one epoch on with `entries`, its head not signed yet; null where it is at the last epoch.
function next(reg: PluginRegistry, entries: readonly InstalledPlugin[]): PluginRegistry | null {
  return reg.epoch >= MAX_EPOCH ? null : { ...reg, epoch: reg.epoch + 1, entries, head_sig: null };
}

/// Plugin `id` turned on or off for the workspace; null where it is not installed or the registry is at its last epoch.
export function withEnabled(reg: PluginRegistry, id: string, enabled: boolean): PluginRegistry | null {
  if (!reg.entries.some((e) => e.id === id)) return null;
  return next(reg, reg.entries.map((e) => (e.id === id ? { ...e, enabled } : e)));
}

/// Plugin `id` taken out of the workspace; null as `withEnabled`.
export function without(reg: PluginRegistry, id: string): PluginRegistry | null {
  if (!reg.entries.some((e) => e.id === id)) return null;
  return next(reg, reg.entries.filter((e) => e.id !== id));
}

/// The same body at the same epoch, its head to be signed again.
export const unsigned = (reg: PluginRegistry): PluginRegistry => ({ ...reg, head_sig: null });

/// The registry with its head signed: `sigHex` of `registryHeadPayload` by the device of key `keyId`, the member the lock
/// says it is `sub`.
export const signedHead = (reg: PluginRegistry, keyId: string, sub: string, sigHex: string): PluginRegistry => ({
  ...reg,
  head_sig: { key_id: keyId, signer_sub: sub, sig_hex: sigHex },
});
