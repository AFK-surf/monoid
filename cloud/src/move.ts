// Moving one cloud's accounts into another (the user, 2026-11-12: still.fail's into monoid's, which then answers as
// still.fail too: guests.ts). Both are deployed with MOVING set first: every other /v1/ call is answered 503 moving
// (clients wait and try again, as for any service unavailable; none is signed out), so nothing changes while it is
// copied. scripts/move-cloud.ts then reads all of the first (export, the icons kept in its bucket) and writes it into
// the second (import), which takes the first's keys (keys.json) so every token, session, credential and sealed value
// stays good; then the first forwards to the second (FORWARD_TO) and MOVING goes from both.
//
//   POST /v1/admin/move/export          the Directory's tables and each account's object (ADMIN_TOKEN)
//   GET  /v1/admin/move/icons           the icons kept in the bucket, by name
//   PUT  /v1/admin/move/icons/<name>    one put in this one's bucket
//   POST /v1/admin/move/import          the export, in place of all this one has
import { bearerToken, denied, digest, reply } from "./auth";
import type { DirectoryCalls, EnvBase } from "./env";
import { retryRead, unavailable } from "./releases";

/** What moving needs of the Env: its Directory's moving calls alone, so another Directory class with them passes. */
export type MoveEnv = EnvBase & { DIRECTORY: DirectoryCalls<"moveAccounts" | "moveExport" | "moveImport"> };

/**
 * What a cloud running this may add, each optional: `onDenied`, told of a refused call in place of the console line;
 * `onExported`, told how many accounts an export held before it is answered.
 */
export type MoveHooks = {
  onDenied?(info: { path: string; method: string; status: number; reason: string }): void;
  onExported?(accountCount: number): Promise<void> | void;
};

type Moved = { directory: Record<string, Record<string, unknown>[]>; accounts: Record<string, Record<string, unknown>> };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isValidSession(value: unknown): boolean {
  return isPlainObject(value)
    && typeof value.expires === "number" && Number.isFinite(value.expires)
    && typeof value.idle === "number" && Number.isFinite(value.idle);
}

function isValidAccount(sub: string, kept: Record<string, unknown>): boolean {
  if (!Object.hasOwn(kept, "account") || kept.account === undefined) return true;
  if (!isPlainObject(kept.account) || kept.account.sub !== sub) return false;
  return Array.isArray(kept.account.sessions) && kept.account.sessions.every(isValidSession);
}

function parseMoved(raw: unknown): Moved | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.directory) || !isPlainObject(raw.accounts)) return null;
  for (const rows of Object.values(raw.directory)) {
    if (!Array.isArray(rows) || !rows.every(isPlainObject)) return null;
  }
  for (const [sub, kept] of Object.entries(raw.accounts)) {
    if (sub.length === 0 || !isPlainObject(kept) || !isValidAccount(sub, kept)) return null;
  }
  return {
    directory: raw.directory as Moved["directory"],
    accounts: raw.accounts as Moved["accounts"],
  };
}

/** Whether this is MOVING's way in, the only one answered while MOVING. */
export const isMoveCall = (path: string) => path.startsWith("/v1/admin/move/");

/** The answer to every other /v1/ call while MOVING: wait and try again. */
export const moving = () => reply({ error: "moving", message: "Moving to a new home: back in a few minutes, nothing is lost. Try again in a minute." }, 503, { "retry-after": "60" });

const ICON_NAME = /^[0-9a-f]{32}\.(png|webp|jpeg|gif)$/;

export async function moveApi(request: Request, env: MoveEnv, path: string, hooks: MoveHooks = {}): Promise<Response> {
  const supplied = bearerToken(request);
  if (!env.ADMIN_TOKEN || env.ADMIN_TOKEN.length < 43 || !supplied || (await digest(supplied)) !== (await digest(env.ADMIN_TOKEN))) {
    const info = { path, method: request.method, status: 401, reason: "invalid_admin_token" };
    if (hooks.onDenied) hooks.onDenied(info);
    else console.warn("move denied:", JSON.stringify(info));
    return denied();
  }
  const directory = env.DIRECTORY.getByName("primary");
  if (path === "/v1/admin/move/export" && request.method === "POST") {
    // Only while MOVING: both clouds deploy with MOVING first so nothing mutates mid-export.
    if (!env.MOVING) return reply({ error: "not_moving" }, 409);
    const accounts: Moved["accounts"] = {};
    for (const sub of await directory.moveAccounts()) accounts[sub] = await env.ACCOUNTS.getByName(sub).moveExport();
    const exported = { directory: await directory.moveExport(), accounts } satisfies Moved;
    if (hooks.onExported) await hooks.onExported(Object.keys(accounts).length);
    return reply(exported);
  }
  if (path === "/v1/admin/move/import" && request.method === "POST") {
    // Only while MOVING: a cloud in use is never written over.
    if (!env.MOVING) return reply({ error: "not_moving" }, 409);
    const moved = parseMoved(await request.json().catch(() => null));
    if (!moved) return reply({ error: "invalid_request" }, 400);
    const tables = await directory.moveImport(moved.directory as never);
    for (const [sub, kept] of Object.entries(moved.accounts)) await env.ACCOUNTS.getByName(sub).moveImport(kept);
    return reply({ tables, accounts: Object.keys(moved.accounts).length });
  }
  const bucket = env.RELEASES;
  if (path === "/v1/admin/move/icons" && request.method === "GET") {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const from: string | undefined = cursor;
      const got = await retryRead<R2Objects | null>(async () => (bucket ? bucket.list({ prefix: "icons/", cursor: from }) : null));
      if (!got.ok) return unavailable("icons/", got.error);
      const page = got.value ?? { objects: [], truncated: false as const };
      names.push(...page.objects.map((o) => o.key.slice("icons/".length)).filter((n) => ICON_NAME.test(n)));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return reply({ icons: names });
  }
  const icon = /^\/v1\/admin\/move\/icons\/([^/]+)$/.exec(path)?.[1];
  if (icon && request.method === "PUT" && ICON_NAME.test(icon) && bucket) {
    if (!env.MOVING) return reply({ error: "not_moving" }, 409);
    const type = request.headers.get("content-type") ?? "application/octet-stream";
    const body = await request.arrayBuffer();
    const got = await retryRead(() => bucket.put(`icons/${icon}`, body, { httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" } }));
    if (!got.ok) return unavailable(`icons/${icon}`, got.error);
    return reply({ kept: icon });
  }
  return reply({ error: "not_found" }, 404);
}
