// Allowlisted organization RPC dispatcher for agent-station account & subscription management.
// Maps typed `accounts.*` RPC methods to existing admin routes using a synthetic home-workspace owner Viewer.
// Never acts as an arbitrary HTTP proxy and never forwards chats/sessions payloads over the presence socket.
import type { Admin } from "../api/admin.ts";
import type { Cloud } from "../cloud/state.ts";
import type { Viewer } from "../mesh/credential.ts";
import { isLang } from "../ops/i18n.ts";

export type OrgRpcCall = { method: string; params?: unknown; actor?: unknown };
export type OrgRpcReply = { status: number; body: unknown };

const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

const UPDATE_ALLOWED_KEYS = new Set([
  "name",
  "enabled",
  "priority",
  "maxConcurrentSessions",
  "newAccountProtection",
  "disabledModels",
  "enableModels",
  "disableModels",
  "modelPolicy",
  "allowedModels",
  "claudeArtifacts",
  "fast",
  "backgroundOnMessage",
  "contextDefault",
  "directQuota",
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function safeId(v: unknown): string | null {
  return typeof v === "string" && SAFE_ID_RE.test(v) ? v : null;
}

const PROFILE_VIEW_KEYS = [
  "id",
  "name",
  "runtime",
  "runtimes",
  "service",
  "email",
  "access",
  "model",
  "models",
  "modelPolicy",
  "disabledModels",
  "machine",
  "enabled",
  "backgroundOnMessage",
  "claudeArtifacts",
  "directQuota",
  "maxConcurrentSessions",
  "newAccountProtection",
  "priority",
  "contextDefault",
  "fast",
  "check",
  "serving",
  "quota",
  "share",
  "shareable",
] as const;

function actorOf(raw: unknown): { email: string; sub: string; readOnly: boolean } {
  if (!isRecord(raw)) return { email: "", sub: "", readOnly: false };
  return {
    email: typeof raw.email === "string" ? raw.email.slice(0, 200) : "",
    sub: typeof raw.sub === "string" ? raw.sub.slice(0, 200) : "",
    readOnly: raw.readOnly === true,
  };
}

function projectProfile(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const out: Record<string, unknown> = {};
  for (const k of PROFILE_VIEW_KEYS) {
    if (k in raw) out[k] = raw[k];
  }
  return out;
}

function projectOverview(raw: unknown, id?: string, readOnly = false): Record<string, unknown> {
  const ov = isRecord(raw) ? raw : {};
  const out: Record<string, unknown> = {
    profiles: Array.isArray(ov.profiles) ? ov.profiles.map(projectProfile) : [],
    logins: readOnly ? [] : (Array.isArray(ov.logins) ? ov.logins : []),
    consoleOnly: ov.profileMode === "console_only" || ov.consoleOnly === true,
  };
  if (Array.isArray(ov.machineLogins)) out.machineLogins = ov.machineLogins;
  if (typeof id === "string" && id.length > 0) out.id = id;
  return out;
}

function pickPatch(raw: unknown): Record<string, unknown> | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (UPDATE_ALLOWED_KEYS.has(k)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function readAnswerJson(answer: { status: number; body: unknown }): Promise<OrgRpcReply> {
  let text = "";
  const raw = answer.body;
  if (Buffer.isBuffer(raw)) text = raw.toString("utf8");
  else if (typeof raw === "string") text = raw;
  else if (raw instanceof Uint8Array) text = Buffer.from(raw).toString("utf8");
  else if (raw !== null && raw !== undefined) {
    return { status: answer.status, body: raw };
  }
  if (!text) return { status: answer.status, body: {} };
  try {
    return { status: answer.status, body: JSON.parse(text) };
  } catch {
    return { status: answer.status, body: { error: text.slice(0, 400) } };
  }
}

export function orgAccountsRpcHandler(
  admin: () => Admin,
  cloud: Cloud,
  extra?: { isConsoleOnly?: () => boolean },
): (call: OrgRpcCall) => Promise<OrgRpcReply> {
  return async (call) => {
    const state = cloud.state;
    if (cloud.provider() !== "stillfail" || cloud.removed() || state?.org?.managed !== true || state.org.mode !== "agent") {
      return { status: 403, body: { error: "org_managed_agent_only" } };
    }
    const workspace = state.workspace ?? "";
    if (!workspace) return { status: 503, body: { error: "station_not_bound" } };
    const params = isRecord(call.params) ? call.params : {};
    const actor = actorOf(call.actor);
    if (actor.readOnly && call.method !== "accounts.list") {
      return { status: 403, body: { error: "forbidden" } };
    }
    const viewer: Viewer = {
      sub: actor.sub,
      email: actor.email,
      name: "",
      role: actor.readOnly ? "viewer" : "owner",
      workspace,
      device: "org-console",
      home: true,
    };

    const dispatch = async (method: string, path: string, body?: unknown): Promise<OrgRpcReply> => {
      const hasBody = body !== undefined;
      const ans = await admin().handle({
        method,
        path,
        query: [],
        search: "",
        headers: hasBody ? { "content-type": "application/json" } : {},
        body: hasBody ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0),
        viewer,
        lang: isLang(params.lang) ? params.lang : "en",
      });
      return readAnswerJson(ans);
    };

    const withConsoleFlag = (payload: Record<string, unknown>) => {
      if (extra?.isConsoleOnly) payload.consoleOnly = extra.isConsoleOnly() === true;
      return payload;
    };

    switch (call.method) {
      case "accounts.list": {
        const res = await dispatch("GET", "/overview");
        if (res.status >= 300) return res;
        return { status: res.status, body: withConsoleFlag(projectOverview(res.body, undefined, actor.readOnly)) };
      }
      case "accounts.create": {
        const body = isRecord(params.body) ? params.body : {};
        if (!isRecord(body.access) || typeof body.access.kind !== "string" || body.access.kind.trim() === "") {
          return { status: 400, body: { error: "access_required" } };
        }
        const res = await dispatch("POST", "/profiles", body);
        if (res.status >= 300) return res;
        const data = isRecord(res.body) ? res.body : {};
        return { status: res.status, body: withConsoleFlag(projectOverview(data.overview, typeof data.id === "string" ? data.id : undefined)) };
      }
      case "accounts.claude_token": {
        const res = await dispatch("POST", "/profiles/claude-token", isRecord(params.body) ? params.body : {});
        if (res.status >= 300) return res;
        const data = isRecord(res.body) ? res.body : {};
        return { status: res.status, body: withConsoleFlag(projectOverview(data.overview, typeof data.id === "string" ? data.id : undefined)) };
      }
      case "accounts.update": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        const patch = pickPatch(params.body);
        if (!patch) return { status: 400, body: { error: "invalid_request" } };
        const res = await dispatch("PUT", `/profiles/${encodeURIComponent(id)}`, patch);
        if (res.status >= 300) return res;
        return { status: res.status, body: withConsoleFlag(projectOverview(res.body, id)) };
      }
      case "accounts.delete": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        const res = await dispatch("DELETE", `/profiles/${encodeURIComponent(id)}`);
        if (res.status >= 300) return res;
        return { status: res.status, body: withConsoleFlag(projectOverview(res.body)) };
      }
      case "accounts.check": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        return dispatch("POST", `/profiles/${encodeURIComponent(id)}/check`, {
          byPerson: true,
          recheck: params.recheck === true,
        });
      }
      case "accounts.quota": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        return dispatch("POST", `/profiles/${encodeURIComponent(id)}/quota`, {});
      }
      case "accounts.login_token": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        const body = isRecord(params.body) ? params.body : {};
        const res = await dispatch("POST", `/profiles/${encodeURIComponent(id)}/login-token`, body);
        if (res.status >= 300) return res;
        const data = isRecord(res.body) ? res.body : {};
        return { status: res.status, body: withConsoleFlag(projectOverview(data.overview, id)) };
      }
      case "accounts.login.status": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        return dispatch("GET", `/profiles/${encodeURIComponent(id)}/login`);
      }
      case "accounts.login.start": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        return dispatch("POST", `/profiles/${encodeURIComponent(id)}/login`, {});
      }
      case "accounts.login.code": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        const body = isRecord(params.body) ? params.body : {};
        return dispatch("POST", `/profiles/${encodeURIComponent(id)}/login-code`, body);
      }
      case "accounts.login.cancel": {
        const id = safeId(params.profile);
        if (!id) return { status: 400, body: { error: "invalid_profile_id" } };
        return dispatch("DELETE", `/profiles/${encodeURIComponent(id)}/login`);
      }
      case "accounts.login.new": {
        const body = isRecord(params.body) ? params.body : {};
        return dispatch("POST", "/logins", body);
      }
      case "accounts.login.new_code": {
        const loginId = safeId(params.login);
        if (!loginId) return { status: 400, body: { error: "invalid_login_id" } };
        const body = isRecord(params.body) ? params.body : {};
        return dispatch("POST", `/logins/${encodeURIComponent(loginId)}/code`, body);
      }
      case "accounts.login.new_cancel": {
        const loginId = safeId(params.login);
        if (!loginId) return { status: 400, body: { error: "invalid_login_id" } };
        return dispatch("DELETE", `/logins/${encodeURIComponent(loginId)}`);
      }
      default:
        return { status: 400, body: { error: "unknown_rpc_method" } };
    }
  };
}
