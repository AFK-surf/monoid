// Shared callback query planning and completion helpers for the standalone OAuth pages
// (pages/l4es.tsx, pages/slack.tsx, pages/vault-oauth.tsx). Keeping the plan pure ensures each page's
// render branches match its effect early-returns 1:1, and catching rejections across takeSignedIn,
// accounts and core().call prevents permanent loading states.

export interface OAuthAccount {
  sub: string;
  email: string;
}

export interface OAuthDeps {
  takeSignedIn: () => Promise<void>;
  accounts: () => Promise<OAuthAccount[]>;
  call: (method: string, params: Record<string, unknown>) => Promise<unknown>;
}

function readNonBlank(obj: object, key: "message" | "code"): string | null {
  try {
    const value = (obj as Record<string, unknown>)[key];
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  } catch {
    return null;
  }
}

function validAccounts(raw: unknown): OAuthAccount[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is OAuthAccount => (
    typeof item === "object"
    && item !== null
    && typeof (item as { sub?: unknown }).sub === "string"
    && (item as { sub: string }).sub.trim() !== ""
  ));
}

/** Readable error text from any thrown or rejected value. */
export function errorMessage(error: unknown): string {
  if (typeof error === "string") return error.trim();
  if (typeof error === "object" && error !== null) {
    const msg = readNonBlank(error, "message");
    if (msg !== null) return msg;
    const code = readNonBlank(error, "code");
    if (code !== null) return code;
    try {
      if (error instanceof Error) return "";
    } catch {
      return "";
    }
  }
  if (error == null) return "";
  try {
    return String(error);
  } catch {
    return "";
  }
}

/** Machine error code when present on a rejected value, otherwise its message. */
export function errorCode(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code = readNonBlank(error, "code");
    if (code !== null) return code;
  }
  return errorMessage(error);
}

// ---------------------------------------------------------------------------
// L4ES (/l4es/connected)
// ---------------------------------------------------------------------------

export type L4esPlan =
  | { kind: "error"; error: string }
  | { kind: "finish"; workspace: string; code: string; state: string; iss: string | null };

export type L4esResult = "connected" | "signedOut" | { error: string };

/** Classifies `/l4es/connected` query params so render and effect agree 1:1. */
export function planL4esCallback(search: string): L4esPlan {
  const query = new URLSearchParams(search);
  const said = query.get("error")?.trim() ?? "";
  if (said) return { kind: "error", error: said };
  const code = query.get("code") ?? "";
  if (!code.trim()) return { kind: "error", error: "l4es_refused" };
  const iss = query.get("iss");
  return {
    kind: "finish",
    workspace: query.get("workspace") ?? "",
    code,
    state: query.get("state") ?? "",
    iss: iss && iss.trim() ? iss : null,
  };
}

/** Finishes the L4ES code with each signed-in account until the one that began succeeds. */
export async function finishL4es(
  plan: Extract<L4esPlan, { kind: "finish" }>,
  deps: OAuthDeps,
): Promise<L4esResult> {
  try {
    await deps.takeSignedIn();
    const signedIn = validAccounts(await deps.accounts());
    if (signedIn.length === 0) return "signedOut";
    let last = "forbidden";
    for (const { sub } of signedIn) {
      try {
        await deps.call("workspace.finishL4es", {
          account: sub,
          workspace: plan.workspace,
          code: plan.code,
          state: plan.state,
          ...(plan.iss ? { iss: plan.iss } : {}),
        });
        return "connected";
      } catch (error) {
        last = errorCode(error);
        if (last !== "forbidden" && last !== "workspace_not_found") return { error: last };
      }
    }
    return { error: last };
  } catch (error) {
    return { error: errorCode(error) };
  }
}

// ---------------------------------------------------------------------------
// Slack install (/slack/installed)
// ---------------------------------------------------------------------------

export type SlackTarget = { workspace: string } | { station: string };

export type SlackPlan =
  | { kind: "notInstalled" }
  | { kind: "install"; code: string; state: string; target: SlackTarget };

export type SlackResult = { team: string | null } | { error: string } | "signedOut";

/** Classifies `/slack/installed` query params so render and effect agree 1:1. */
export function planSlackCallback(search: string): SlackPlan {
  const query = new URLSearchParams(search);
  const error = query.get("error")?.trim() ?? "";
  const code = query.get("code") ?? "";
  const state = query.get("state") ?? "";
  if (error || !code.trim() || !state.trim()) return { kind: "notInstalled" };
  const station = (state.split("~")[0] ?? "").trim();
  if (!station) return { kind: "notInstalled" };
  if (station.endsWith("/hub")) {
    const workspace = station.slice(0, -4).trim();
    if (!workspace) return { kind: "notInstalled" };
    return { kind: "install", code, state, target: { workspace } };
  }
  return { kind: "install", code, state, target: { station } };
}

/** Hands the Slack install code to the station or workspace hub named in state. */
export async function finishSlack(
  plan: Extract<SlackPlan, { kind: "install" }>,
  deps: OAuthDeps,
): Promise<SlackResult> {
  try {
    await deps.takeSignedIn();
    if (validAccounts(await deps.accounts()).length === 0) return "signedOut";
    const res = await deps.call("slack.installed", { code: plan.code, state: plan.state, ...plan.target }) as { team?: unknown } | null | undefined;
    const team = typeof res?.team === "string" && res.team.trim() ? res.team : null;
    return { team };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

// ---------------------------------------------------------------------------
// Vault OAuth (/vault/oauth)
// ---------------------------------------------------------------------------

export type VaultOauthPlan =
  | { kind: "done" }
  | { kind: "notOurs" }
  | { kind: "handoff"; to: string }
  | { kind: "web"; workspace: string; query: string };

export type VaultOauthResult = { name: string } | { error: string } | "signedOut";

/** The state's `{n, w, b}` (vault/oauth.ts `stateText`); null when it is not one. */
export function vaultOauthStateOf(state: string): { w: string; b: string } | null {
  try {
    const v: unknown = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(state.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))));
    if (typeof v !== "object" || v === null) return null;
    const { w, b } = v as { w?: unknown; b?: unknown };
    return typeof w === "string" && typeof b === "string" ? { w, b } : null;
  } catch {
    return null;
  }
}

/** Where the query goes on to (vault/oauth.ts `handedTo` and `APP_SCHEME`, the same rule): null for this page's own. */
export function vaultOauthHandedTo(back: string, query: string): string | null {
  if (/^http:\/\/127\.0\.0\.1:\d{1,5}\/[\w/.-]*$/.test(back)) return `${back}?${query}`;
  if (/^(stillfail(-[a-z]+)?|monoid(-[a-z]+)?|fail\.still\.[a-z0-9.]+|build\.monoid\.[a-z0-9.]+)$/.test(back)) return `${back}://auth/vault?${query}`;
  return null;
}

/** Classifies `/vault/oauth` query params so render and effect agree 1:1. */
export function planVaultOauthCallback(search: string): VaultOauthPlan {
  const query = search.replace(/^\?/, "");
  const params = new URLSearchParams(query);
  if (params.has("done")) return { kind: "done" };
  const said = vaultOauthStateOf(params.get("state") ?? "");
  if (!said) return { kind: "notOurs" };
  const to = vaultOauthHandedTo(said.b, query);
  if (to !== null) return { kind: "handoff", to };
  if (said.b !== "web" || !said.w.trim()) return { kind: "notOurs" };
  return { kind: "web", workspace: said.w, query };
}

/** Completes a web-initiated vault OAuth callback in this browser's core. */
export async function finishVaultOauth(
  plan: Extract<VaultOauthPlan, { kind: "web" }>,
  deps: OAuthDeps,
): Promise<VaultOauthResult> {
  try {
    await deps.takeSignedIn();
    if (validAccounts(await deps.accounts()).length === 0) return "signedOut";
    const res = await deps.call("vault.oauthComplete", { workspace: plan.workspace, query: plan.query }) as { name?: unknown } | null | undefined;
    return { name: typeof res?.name === "string" ? res.name : "" };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}
