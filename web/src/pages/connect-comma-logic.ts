// Pure logic for the `/connect/comma` one-click authorization page: query parsing, handshake message validation,
// token/hash generation, workspace/station/account eligibility, and runtime display labels.

export const CONNECT_COMMA_CHANNEL = "monoid.connectComma.v1" as const;

export const HELLO_TIMEOUT_MS = 3_000;
export const OFFER_TIMEOUT_MS = 15_000;
export const SLOW_WAIT_MS = 4_000;
export const CONNECT_TIMEOUT_MS = 45_000;
export const AUTO_CLOSE_MS = 1_200;
export const MAX_EAGER_OVERVIEWS = 8;

/** Canonical runtime display names (`pion/client-core/packages/present/src/choose_words.pion` `runtime_label`). */
const RUNTIME_LABELS: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  dsh: "DeepSeek Harness",
  grok: "Grok Build",
  cursor: "Cursor",
  devin: "Devin",
  hermes: "Hermes Agent",
  agy: "Antigravity CLI",
  pi: "Pi",
  copilot: "GitHub Copilot",
  kiro: "Kiro",
  fx: "fx",
  vibe: "Mistral Vibe",
  qoder: "Qoder",
  qodercn: "Qoder CN",
  acp: "ACP",
  mar: "Monoid Agent Runtime",
};

export function runtimeLabel(runtime: string): string {
  return RUNTIME_LABELS[runtime] ?? runtime;
}

export type ParsedQuery =
  | { kind: "signed" }
  | { kind: "refused" }
  | { kind: "valid"; returnOrigin: string; host: string; team: string };

/** Parses `/connect/comma` query parameters. `?signed=1` (without `return`) takes precedence over all other checks. */
export function parseConnectCommaQuery(search: string): ParsedQuery {
  const query = new URLSearchParams(search);
  if (query.get("signed") === "1" && !query.has("return")) return { kind: "signed" };
  if (query.has("signed") || query.has("refused")) return { kind: "refused" };
  const raw = query.get("return");
  if (!raw) return { kind: "refused" };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { kind: "refused" };
  }
  if (url.username || url.password) return { kind: "refused" };
  const secure = url.protocol === "https:" || (url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1"));
  if (!secure) return { kind: "refused" };
  const team = (query.get("name") ?? "").trim().slice(0, 64);
  return { kind: "valid", returnOrigin: url.origin, host: url.host, team };
}

export type OutgoingMessage =
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "hello" }
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "offer"; request_id: string; token_hash: string; workspace: { id: string; name: string }; station: { id: string; name: string } }
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "connected"; device_id: string }
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "failed"; device_id: string; reason: string }
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "cancelled" };

export type IncomingMessage =
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "ready"; team?: string }
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "registered"; request_id?: string; server: string; device_id: string }
  | { channel: typeof CONNECT_COMMA_CHANNEL; type: "refused"; request_id?: string; code: string };

/** Strictly validates an incoming `postMessage` event against `expectedOrigin`, `expectedSource`, and channel schema. */
export function parseIncomingMessage(
  event: { origin: string; source: unknown; data: unknown },
  expectedOrigin: string,
  expectedSource: unknown,
): IncomingMessage | null {
  if (!expectedSource || event.origin !== expectedOrigin || event.source !== expectedSource) return null;
  const d = event.data;
  if (!d || typeof d !== "object") return null;
  const rec = d as Record<string, unknown>;
  if (rec.channel !== CONNECT_COMMA_CHANNEL) return null;
  const requestId = typeof rec.request_id === "string" && rec.request_id.trim() ? rec.request_id.trim() : undefined;
  if (rec.type === "ready") {
    const team = typeof rec.team === "string" ? rec.team.trim().slice(0, 64) : undefined;
    return team ? { channel: CONNECT_COMMA_CHANNEL, type: "ready", team } : { channel: CONNECT_COMMA_CHANNEL, type: "ready" };
  }
  if (rec.type === "registered") {
    if (typeof rec.server !== "string" || !rec.server.trim() || typeof rec.device_id !== "string" || !rec.device_id.trim()) return null;
    return {
      channel: CONNECT_COMMA_CHANNEL,
      type: "registered",
      ...(requestId ? { request_id: requestId } : {}),
      server: rec.server.trim(),
      device_id: rec.device_id.trim(),
    };
  }
  if (rec.type === "refused") {
    const code = typeof rec.code === "string" && rec.code.trim() ? rec.code.trim() : "refused";
    return {
      channel: CONNECT_COMMA_CHANNEL,
      type: "refused",
      ...(requestId ? { request_id: requestId } : {}),
      code,
    };
  }
  return null;
}

/** Generates a unique `request_id` for correlating an `offer` with its `registered`/`refused` reply. */
export function generateRequestId(cryptoApi: Crypto = globalThis.crypto): string {
  if (typeof cryptoApi.randomUUID === "function") return cryptoApi.randomUUID();
  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  return toLowerHex(bytes.buffer);
}

function toBase64Url(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function toLowerHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

/** Generates a 32-byte random `salix_conn_` token and its 64-char lowercase SHA-256 hex digest. */
export async function generateConnectToken(cryptoApi: Crypto = globalThis.crypto): Promise<{ raw: string; tokenHash: string }> {
  const bytes = new Uint8Array(32);
  cryptoApi.getRandomValues(bytes);
  const raw = `salix_conn_${toBase64Url(bytes)}`;
  const digest = await cryptoApi.subtle.digest("SHA-256", new TextEncoder().encode(raw));
  return { raw, tokenHash: toLowerHex(digest) };
}

export type ManagedWorkspace = {
  id: string;
  name: string;
  email: string;
  account: string;
  org: { id: string; name: string } | null;
  orgManaged: boolean;
  locked: boolean;
  ssoLabel: string;
};

export type ListedWorkspaces = { managed: ManagedWorkspace[] } | null;

const MANAGERS = new Set(["owner", "admin"]);

/** Extracts owner/admin workspaces from the `workspaces` topic; returns null until every signed-in account has loaded. */
export function managedWorkspacesOf(value: unknown): ListedWorkspaces {
  if (!Array.isArray(value)) return null;
  const managed: ManagedWorkspace[] = [];
  for (const entry of value as Record<string, unknown>[]) {
    if (entry.loaded !== true && entry.error === undefined) return null;
    const of = (entry.account ?? {}) as { sub?: unknown; email?: unknown };
    if (typeof of.sub !== "string") continue;
    const email = typeof of.email === "string" ? of.email : "";
    for (const w of Array.isArray(entry.workspaces) ? (entry.workspaces as Record<string, unknown>[]) : []) {
      if (typeof w.id !== "string" || !MANAGERS.has(String(w.role)) || managed.some((m) => m.id === w.id)) continue;
      const orgRaw = w.org as { id?: unknown; name?: unknown } | null | undefined;
      const org = orgRaw && typeof orgRaw.id === "string"
        ? { id: orgRaw.id, name: typeof orgRaw.name === "string" ? orgRaw.name : "" }
        : null;
      const uiConfig = w.ui_config as { hidden?: unknown } | null | undefined;
      const hidden = Array.isArray(uiConfig?.hidden) ? uiConfig.hidden : [];
      const orgManaged = hidden.includes("connects");
      const locked = w.locked === true;
      const sso = w.sso_required as { label?: unknown } | null | undefined;
      const ssoLabel = typeof sso?.label === "string" && sso.label ? sso.label : (org?.name || "SSO");
      managed.push({
        id: w.id,
        name: typeof w.name === "string" && w.name !== "" ? w.name : w.id,
        email,
        account: of.sub,
        org,
        orgManaged,
        locked,
        ssoLabel,
      });
    }
  }
  return { managed };
}

export type StationItem = {
  station: string;
  id: string;
  name: string;
  online: boolean;
  reconnecting: boolean;
  blocked: string | null;
  stateText: string;
  summary: string;
  hostIdentity: string;
};

export function parseStations(value: unknown): StationItem[] {
  if (!Array.isArray(value)) return [];
  const out: StationItem[] = [];
  for (const raw of value as Record<string, unknown>[]) {
    if (typeof raw?.station !== "string" || typeof raw?.id !== "string") continue;
    const host = raw.host as { identity?: unknown } | null | undefined;
    out.push({
      station: raw.station,
      id: raw.id,
      name: typeof raw.name === "string" && raw.name !== "" ? raw.name : raw.id,
      online: raw.online === true,
      reconnecting: raw.reconnecting === true,
      blocked: typeof raw.blocked === "string" && raw.blocked !== "" ? raw.blocked : null,
      stateText: typeof raw.stateText === "string" ? raw.stateText : "",
      summary: typeof raw.summary === "string" ? raw.summary : "",
      hostIdentity: typeof host?.identity === "string" ? host.identity : "",
    });
  }
  return out;
}

export type StationConnectStatus = {
  id: string;
  state: string;
  error: string | null;
  lastError: string | null;
};

export type OverviewProfile = {
  id: string;
  name: string;
  email: string;
  runtimes: string[];
  runtimeOrder: string[];
  enabled: boolean;
  serves: boolean;
  withheld: string[];
  checkState: string;
  checkText: string;
  planText: string;
  model: string | null;
  decisionOnly: boolean;
  accessKind: string;
};

export type StationOverviewData = {
  comma: boolean;
  disabledRuntimes: string[];
  profiles: OverviewProfile[];
  connects: StationConnectStatus[];
};

export function parseOverview(value: unknown): StationOverviewData | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  const disabledRuntimes = Array.isArray(rec.disabledRuntimes)
    ? rec.disabledRuntimes.filter((r): r is string => typeof r === "string")
    : [];
  const profiles: OverviewProfile[] = [];
  if (Array.isArray(rec.profiles)) {
    for (const p of rec.profiles as Record<string, unknown>[]) {
      if (typeof p?.id !== "string") continue;
      const check = p.check as { state?: unknown } | null | undefined;
      const access = p.access as { kind?: unknown } | null | undefined;
      profiles.push({
        id: p.id,
        name: typeof p.name === "string" && p.name !== "" ? p.name : p.id,
        email: typeof p.email === "string" ? p.email : "",
        runtimes: Array.isArray(p.runtimes) ? p.runtimes.filter((r): r is string => typeof r === "string") : [],
        runtimeOrder: Array.isArray(p.runtimeOrder) ? p.runtimeOrder.filter((r): r is string => typeof r === "string") : [],
        enabled: p.enabled !== false,
        serves: p.serves !== false,
        withheld: Array.isArray(p.withheld) ? p.withheld.filter((w): w is string => typeof w === "string") : [],
        checkState: typeof check?.state === "string" ? check.state : "",
        checkText: typeof p.checkText === "string" ? p.checkText : "",
        planText: typeof p.planText === "string" ? p.planText : "",
        model: typeof p.model === "string" && p.model !== "" ? p.model : null,
        decisionOnly: p.decisionOnly === true,
        accessKind: typeof access?.kind === "string" ? access.kind : "",
      });
    }
  }
  const connects: StationConnectStatus[] = [];
  if (Array.isArray(rec.connects)) {
    for (const c of rec.connects as Record<string, unknown>[]) {
      if (typeof c?.id !== "string") continue;
      const conn = c.connection as { state?: unknown; error?: unknown; lastError?: unknown } | null | undefined;
      connects.push({
        id: c.id,
        state: typeof conn?.state === "string" ? conn.state : "",
        error: typeof conn?.error === "string" && conn.error ? conn.error : null,
        lastError: typeof conn?.lastError === "string" && conn.lastError ? conn.lastError : null,
      });
    }
  }
  return { comma: rec.comma === true, disabledRuntimes, profiles, connects };
}

export type ClassifiedStation = {
  station: StationItem;
  status: "available" | "reconnecting" | "blocked" | "offline" | "outdated";
  reason: string;
};

export function classifyStations(
  stations: StationItem[],
  overviews: Record<string, StationOverviewData | undefined>,
  outdatedText: string,
): { main: ClassifiedStation[]; unavailable: ClassifiedStation[]; selectable: ClassifiedStation[] } {
  const main: ClassifiedStation[] = [];
  const unavailable: ClassifiedStation[] = [];
  const selectable: ClassifiedStation[] = [];
  for (const s of stations) {
    if (s.blocked) {
      unavailable.push({ station: s, status: "blocked", reason: s.blocked });
      continue;
    }
    if (!s.online) {
      unavailable.push({ station: s, status: "offline", reason: s.summary || s.stateText });
      continue;
    }
    if (s.reconnecting) {
      main.push({ station: s, status: "reconnecting", reason: s.stateText });
      continue;
    }
    const ov = overviews[s.station];
    if (ov && !ov.comma) {
      unavailable.push({ station: s, status: "outdated", reason: outdatedText });
      continue;
    }
    const item: ClassifiedStation = { station: s, status: "available", reason: "" };
    main.push(item);
    selectable.push(item);
  }
  return { main, unavailable, selectable };
}

export type AccountOption = {
  key: string;
  profileId: string;
  name: string;
  runtime: string;
  runtimeName: string;
  planText: string;
  email: string;
  model: string | null;
};

export type UnavailableAccount = {
  profileId: string;
  name: string;
  reason: string;
};

function orderedRuntimes(p: OverviewProfile): string[] {
  if (p.runtimeOrder.length === 0) return p.runtimes;
  const set = new Set(p.runtimes);
  const ordered = p.runtimeOrder.filter((r) => set.has(r));
  const seen = new Set(ordered);
  for (const r of p.runtimes) {
    if (!seen.has(r)) ordered.push(r);
  }
  return ordered;
}

/**
 * Splits a station's profiles into selectable `(profile, runtime)` choices and unavailable profiles.
 * Eligibility requires all of: `enabled !== false`, `serves !== false`, `check.state === "ok"`,
 * `decisionOnly !== true`, `access.kind !== "service"`, `withheld` not containing `workspaceId`,
 * and at least one runtime not in `disabledRuntimes`.
 * Selection keys are scoped by `(workspaceId, stationAddr)` so selections never carry over across machines.
 */
export function classifyAccounts(
  overview: StationOverviewData,
  workspaceId: string,
  stationAddr = "",
): { selectable: AccountOption[]; unavailable: UnavailableAccount[] } {
  const disabled = new Set(overview.disabledRuntimes);
  const selectable: AccountOption[] = [];
  const unavailable: UnavailableAccount[] = [];
  for (const p of overview.profiles) {
    if (p.accessKind === "service" || p.decisionOnly) continue;
    const activeRuntimes = orderedRuntimes(p).filter((r) => !disabled.has(r));
    const ok = p.enabled && p.serves && p.checkState === "ok" && !p.withheld.includes(workspaceId) && activeRuntimes.length > 0;
    if (!ok) {
      unavailable.push({ profileId: p.id, name: p.name, reason: p.checkText });
      continue;
    }
    for (const runtime of activeRuntimes) {
      selectable.push({
        key: `${workspaceId}\0${stationAddr}\0${p.id}\0${runtime}`,
        profileId: p.id,
        name: p.name,
        runtime,
        runtimeName: runtimeLabel(runtime),
        planText: p.planText,
        email: p.email,
        model: p.model,
      });
    }
  }
  return { selectable, unavailable };
}

/**
 * Auto-selection rule (§1.3 + invalidation guard):
 * - Keep `current` when it is still eligible.
 * - Auto-select when `allowAutoPick` is true and exactly 1 option is eligible.
 * - Never silently switch to another option when a user's explicit selection became unavailable (`allowAutoPick = false`).
 * - Never pre-select when 0 or >=2 options are eligible.
 */
export function resolveAutoSelection(eligibleKeys: string[], current: string, allowAutoPick = true): string {
  if (current && eligibleKeys.includes(current)) return current;
  if (allowAutoPick && !current && eligibleKeys.length === 1) return eligibleKeys[0]!;
  return "";
}

/** Computes station addresses whose `overview` topic should be subscribed: first 8 online + any active/selected station. */
export function overviewSubscriptionTargets(
  stations: StationItem[] | null,
  extras: (string | null | undefined)[],
): string[] {
  const targets = stations
    ? stations.filter((s) => s.online && !s.blocked).slice(0, MAX_EAGER_OVERVIEWS).map((s) => s.station)
    : [];
  for (const addr of extras) {
    if (addr && !targets.includes(addr)) targets.push(addr);
  }
  return targets;
}

/** Returns true when a `connect.delete` failure means the connect is already gone (404 or station's 400 `unknown connect <id>`). */
export function isConnectNotFoundError(err: unknown, connectId?: string): boolean {
  const rec = err as { code?: unknown; status?: unknown; message?: unknown } | null | undefined;
  if (rec?.code === "not_found" || rec?.code === "http_404" || rec?.status === 404) return true;
  const msg = typeof rec?.message === "string" ? rec.message : String(err ?? "");
  if (/\bnot[_ ]?found\b|\b404\b/i.test(msg)) return true;
  if (connectId) {
    const escaped = connectId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\bunknown connect\\s+${escaped}(?:$|[^A-Za-z0-9_-])`, "i").test(msg);
  }
  return /\bunknown connect\b/i.test(msg);
}

/** Builds the `bind` payload for `comma.createConnect`. */
export function buildCommaBind(account: AccountOption): {
  runtime: string;
  profile: string;
  profiles: string[];
  model?: string;
} {
  return {
    runtime: account.runtime,
    profile: account.profileId,
    profiles: [account.profileId],
    ...(account.model ? { model: account.model } : {}),
  };
}
