// The `plugin.*` calls' params (views/plugins.ts runs them), apart so the calls' table reads them without the views.
import { CoreError } from "./error.ts";
import { t } from "./i18n.ts";
import { get } from "./util.ts";
import { isAskId } from "./plugin-asks.ts";
import { isPluginId } from "./plugin-registry.ts";

/// A `plugin.<name>` call, its params read (`parsePlugin`).
export type PluginCall =
  | { kind: "setEnabled"; workspace: string; station: string; id: string; enabled: boolean; expectedEpoch: number }
  | { kind: "uninstall"; workspace: string; station: string; id: string; expectedEpoch: number }
  | { kind: "resignHead"; workspace: string; station: string; expectedEpoch: number }
  | { kind: "clearQuarantine"; workspace: string; station: string; id: string }
  /// An agent's pending ask (its id, `pa_…`): read and checked here (`inspectAsk`), approved with the grants the person
  /// saw (and an install's tier; `expectedEpoch` the registry's epoch it was read at, else the ask's) and the kind and
  /// hashes `inspectAsk` showed them, which the ask read again must still name, or rejected.
  | { kind: "inspectAsk"; workspace: string; station: string; ask: string }
  | {
    kind: "approveInstall"; workspace: string; station: string; ask: string; grantedCaps: string; tier: string | null; expectedEpoch: number | null;
    shown: { kind: "install" | "reapprove"; manifestSha256: string; wasmSha256: string };
  }
  | { kind: "rejectInstall"; workspace: string; station: string; ask: string }
  /// An installed plugin's module (`id`, its SHA-256 as the registry names it): where it is kept on this device, read
  /// of the station where it is not (views/plugin-module.ts); `bytes`: its bytes beside the answer even where it is a
  /// file (an app that reads no files by their path: pion/app's plugin view host).
  | { kind: "module"; workspace: string; station: string; id: string; sha256: string; bytes: boolean }
  /// A speech-to-text session of plugin `id` on the station (views/plugin-stt.ts): begun (`stt.start`, the audio it
  /// will be sent and what the person speaks), fed a piece of audio (`stt.audio`, its bytes in base64), ended
  /// (`stt.end`, `commit` or `cancel`, a batch recording's MIME type).
  | { kind: "sttStart"; workspace: string; station: string; id: string; encoding: string; sampleRate: number; channels: number; locale: string; hints: string[] }
  | { kind: "sttAudio"; workspace: string; station: string; session: string; seq: number; audioBase64: string; durationMs: number }
  | { kind: "sttEnd"; workspace: string; station: string; session: string; reason: "commit" | "cancel"; mimeType: string }
  /// The same three run on this device (`plugin.stt.device.*`: the module of plugin `id` the registry on `station`
  /// names, `sha256`, run by the Pion core's own host), and this person's keys of plugin `id` on this device
  /// (`secretStatus` of `keys`, `setSecret` of `key` to `value`, `clearSecret` of `key`): this core runs none and keeps
  /// none, and refuses all six as `unsupported`.
  | { kind: "sttDevice"; op: "start" | "audio" | "end" | "secretStatus" | "setSecret" | "clearSecret"; workspace: string; station: string };

export const PLUGIN_CALLS = ["setEnabled", "uninstall", "resignHead", "clearQuarantine", "inspectAsk", "approveInstall", "rejectInstall", "module", "stt.start", "stt.audio", "stt.end", "stt.device.start", "stt.device.audio", "stt.device.end", "stt.device.secretStatus", "stt.device.setSecret", "stt.device.clearSecret"];

/// A provider's secret's key as a manifest names one; how many a status asks of; the most and least a value is (UTF-8
/// bytes).
const SECRET_KEY = /^[a-z][a-z0-9_]{0,63}$/;
const SECRET_KEYS_MOST = 16;
const SECRET_BYTES_MOST = 8192;
const SECRET_BYTES_LEAST = 4;

/// `s`'s length in UTF-8 bytes.
function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

/// The station a provider the app carries built in is asked of (`plugin.stt.device.start`), and the `scope` its keys
/// are kept under on this device whatever the workspace (`plugin.stt.device.*Secret*`).
export const STT_BUILTIN = "builtin";

/// A device start's `config` (`cc_plugin_stt_device.pion` `stt_config_of`): none or null; else an object of at most 16
/// keys (`[A-Za-z0-9._-]{1,64}`), each a string, a boolean or a whole number, at most 2048 bytes spelled as JSON.
export function sttConfigOk(c: unknown): boolean {
  if (c === undefined || c === null) return true;
  if (typeof c !== "object" || Array.isArray(c)) return false;
  const entries = Object.entries(c as Record<string, unknown>);
  if (entries.length > 16) return false;
  for (const [k, v] of entries) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(k)) return false;
    if (!(typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isSafeInteger(v)))) return false;
  }
  return utf8Bytes(JSON.stringify(c)) <= 2048;
}

/// A speech-to-text session's id as the station spells it (host_plugins `is_stt_session`).
const STT_SESSION = /^stt-[0-9a-f]{24}$/;

export const missing = (field: string) => CoreError.invalid(t("core-misc.params.missing", { field }));

/// A `plugin.<name>` call's params; null where `name` is no such call. Throws what is missing or wrong.
export function parsePlugin(name: string, params: unknown): PluginCall | null {
  if (!name.startsWith("plugin.") || !PLUGIN_CALLS.includes(name.slice(7))) return null;
  const text = (field: string) => {
    const v = get(params, field);
    if (typeof v !== "string" || v === "") throw missing(field);
    return v;
  };
  const epoch = () => {
    const v = get(params, "expectedEpoch");
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) throw missing("expectedEpoch");
    return v;
  };
  const askId = () => {
    const id = text("ask");
    if (!isAskId(id)) throw missing("ask");
    return id;
  };
  const sha = (field: string) => {
    const v = text(field);
    if (!/^[0-9a-f]{64}$/.test(v)) throw missing(field);
    return v;
  };
  const workspace = text("workspace");
  if (name === "plugin.stt.device.secretStatus" || name === "plugin.stt.device.setSecret" || name === "plugin.stt.device.clearSecret") {
    if (!isPluginId(text("id"))) throw missing("id");
    const scope = get(params, "scope");
    if (!(scope === undefined || scope === null || scope === STT_BUILTIN)) throw missing("scope");
    const op = name.slice(18) as "secretStatus" | "setSecret" | "clearSecret";
    if (op === "secretStatus") {
      const keys = get(params, "keys");
      if (!Array.isArray(keys) || keys.length < 1 || keys.length > SECRET_KEYS_MOST || keys.some((k) => typeof k !== "string" || !SECRET_KEY.test(k))) throw missing("keys");
    } else {
      const key = get(params, "key");
      if (typeof key !== "string" || !SECRET_KEY.test(key)) throw missing("key");
      if (op === "setSecret") {
        const value = get(params, "value");
        // (as plugin_proto's check_secret_value holds a secret: 4 bytes at least, no CR, LF or NUL)
        if (typeof value !== "string" || utf8Bytes(value) < SECRET_BYTES_LEAST || utf8Bytes(value) > SECRET_BYTES_MOST || /[\r\n\0]/.test(value)) throw missing("value");
      }
    }
    return { kind: "sttDevice", op, workspace, station: "" };
  }
  const station = text("station");
  if (station.includes("/")) throw missing("station");
  if (name.startsWith("plugin.stt.device.")) {
    const op = name.slice(18) as "start" | "audio" | "end";
    if (op === "start") {
      if (!isPluginId(text("id"))) throw missing("id");
      // (a provider built in is the host's own module: its hash may be left out)
      const given = get(params, "sha256");
      if (!(station === STT_BUILTIN && (given === undefined || given === null))) sha("sha256");
      if (!sttConfigOk(get(params, "config"))) throw missing("config");
    } else if (!STT_SESSION.test(text("sessionId"))) throw missing("sessionId");
    return { kind: "sttDevice", op, workspace, station };
  }
  if (name === "plugin.stt.start") {
    const id = text("id");
    if (!isPluginId(id)) throw missing("id");
    const int = (field: string, dflt: number, lo: number, hi: number) => {
      const v = get(params, field);
      if (v === undefined || v === null) return dflt;
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < lo || v > hi) throw missing(field);
      return v;
    };
    const locale = get(params, "locale");
    if (locale !== undefined && locale !== null && (typeof locale !== "string" || locale.length > 35)) throw missing("locale");
    const hints = get(params, "hints");
    if (hints !== undefined && hints !== null && (!Array.isArray(hints) || hints.length > 64 || hints.some((h) => typeof h !== "string" || h.length > 128))) throw missing("hints");
    return { kind: "sttStart", workspace, station, id, encoding: text("encoding"), sampleRate: int("sampleRate", 16000, 8000, 48000), channels: int("channels", 1, 1, 2), locale: typeof locale === "string" ? locale : "", hints: Array.isArray(hints) ? (hints as string[]) : [] };
  }
  if (name === "plugin.stt.audio") {
    const session = text("sessionId");
    if (!STT_SESSION.test(session)) throw missing("sessionId");
    const seq = get(params, "seq");
    const ms = get(params, "durationMs");
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) throw missing("seq");
    if (typeof ms !== "number" || !Number.isSafeInteger(ms) || ms < 0 || ms > 600000) throw missing("durationMs");
    return { kind: "sttAudio", workspace, station, session, seq, audioBase64: text("audioBase64"), durationMs: ms };
  }
  if (name === "plugin.stt.end") {
    const session = text("sessionId");
    if (!STT_SESSION.test(session)) throw missing("sessionId");
    const reason = text("reason");
    if (reason !== "commit" && reason !== "cancel") throw missing("reason");
    const mime = get(params, "mimeType");
    if (mime !== undefined && mime !== null && typeof mime !== "string") throw missing("mimeType");
    return { kind: "sttEnd", workspace, station, session, reason, mimeType: typeof mime === "string" ? mime : "" };
  }
  switch (name.slice(7)) {
    case "setEnabled": {
      const id = text("id");
      const enabled = get(params, "enabled");
      if (typeof enabled !== "boolean") throw missing("enabled");
      return { kind: "setEnabled", workspace, station, id, enabled, expectedEpoch: epoch() };
    }
    case "uninstall": {
      const id = text("id");
      return { kind: "uninstall", workspace, station, id, expectedEpoch: epoch() };
    }
    case "resignHead":
      return { kind: "resignHead", workspace, station, expectedEpoch: epoch() };
    case "inspectAsk":
      return { kind: "inspectAsk", workspace, station, ask: askId() };
    case "rejectInstall":
      return { kind: "rejectInstall", workspace, station, ask: askId() };
    case "module": {
      const id = text("id");
      if (!isPluginId(id)) throw missing("id");
      return { kind: "module", workspace, station, id, sha256: sha("sha256"), bytes: get(params, "bytes") === true };
    }
    case "approveInstall": {
      const ask = askId();
      const shownKind = text("kind");
      if (shownKind !== "install" && shownKind !== "reapprove") throw missing("kind");
      const shown = { kind: shownKind, manifestSha256: sha("manifestSha256"), wasmSha256: sha("wasmSha256") } as const;
      const grantedCaps = text("grantedCaps");
      const tier = get(params, "tier");
      if (tier !== undefined && tier !== null && typeof tier !== "string") throw missing("tier");
      return { kind: "approveInstall", workspace, station, ask, grantedCaps, tier: typeof tier === "string" ? tier : null, expectedEpoch: get(params, "expectedEpoch") === undefined || get(params, "expectedEpoch") === null ? null : epoch(), shown };
    }
    default:
      return { kind: "clearQuarantine", workspace, station, id: text("id") };
  }
}
