// Shared helpers and fixtures for cloud/test/admin-scale*.test.ts.
import assert from "node:assert/strict";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { harness } from "./harness.ts";

// deno-lint-ignore no-explicit-any
export type J = any;
/** A module of the console's, untyped here: each is checked by its own tsconfig, not the cloud's. */
export const untyped = (path: string): Promise<J> => import(path);
await untyped("../../test/admin-words.ts");
export const { list, overview, user, workspace } = await untyped("../../web/src/admin/views/admin.ts");
export const { overviewOf, pagedView, pagesValue, userLists, workspaceLists } = await untyped("../../web/src/admin/pages.ts");
export type Page = { now: number; all: number; total: number; counts: Record<string, number>; filter: string; sort: string; next_cursor: string | null; has_more: boolean; [rows: string]: J };

/** A cursor's parts, read back. */
export const atobUrl = (cursor: string) => Buffer.from(cursor, "base64url").toString("utf8");
/** The workflow that puts releases out (status.ts RELEASING), as GitHub's OIDC token says it. */
export const RELEASING = await (async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid: "actions", alg: "RS256", use: "sig" } };
})();
export const releaseToken = (h: { origin: string }) =>
  new SignJWT({ repository: "o/r", repository_id: "42", workflow_ref: "o/r/.github/workflows/pipeline.yml@refs/heads/main" })
    .setProtectedHeader({ alg: "RS256", kid: "actions" })
    .setIssuer("https://token.actions.githubusercontent.com")
    .setAudience(h.origin)
    .setIssuedAt()
    .setExpirationTime("10 years")
    .sign(RELEASING.privateKey);

export const SPEC = { users: 260, workspaces: 140, codes: 120, pending: 25, feedback: 40, seed: 11 };

export async function seeded(spec = SPEC) {
  const h = await harness();
  const tokens = await h.login("alice");
  const admin = h.as(tokens, "admin");
  assert.equal(await (await h.object("DIRECTORY", "primary")).seedScale(spec), null);
  const get = async (path: string): Promise<J> => {
    const answer = await admin("GET", path);
    assert.equal(answer.status, 200, `${path}: ${answer.status}`);
    return answer.json();
  };
  return { h, tokens, admin, get };
}

/** An answer of an object, as plain values. */
export const plain = (v: unknown): J => JSON.parse(JSON.stringify(v));

/** Every page of `name` as asked, `limit` at a time, of the Directory itself (as many as the console's checks ask, more
 * than an account's requests a minute let through the API: what that adds is held by the tests after this). */
export async function pages(directory: J, name: string, ask: { q?: string; filter?: string; sort?: string }, limit: number): Promise<Page[]> {
  const out: Page[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 1000; i++) {
    const asked = { limit, cursor, q: ask.q ?? "", filter: ask.filter ?? null, sort: ask.sort ?? null };
    const page: Page = plain(name === "users" ? await directory.adminUsersPage(asked) : name === "workspaces" ? await directory.adminWorkspacesPage(asked) : await directory.adminInviteCodesPage(asked, false));
    out.push(page);
    if (!page.has_more) return out;
    assert.ok(page.next_cursor);
    cursor = page.next_cursor;
  }
  throw new Error("pages without end");
}

export const FILTERS: Record<string, string[]> = {
  users: ["all", "active", "new", "stuck", "dormant", "creators", "beta", "blocked", "pending", "bogus"],
  workspaces: ["all", "bare", "stale", "outdated", "invited", "full", "hub", "bogus"],
  "invite-codes": ["all", "open", "used", "expired", "revoked"],
};
export const SORTS: Record<string, (string | undefined)[]> = {
  users: [undefined, "created", "workspaces", "name", "bogus"],
  workspaces: [undefined, "created", "members", "name"],
  "invite-codes": [undefined],
};
export const QUERIES = ["", "acme", "user1 example", "ΟΔΥΣΣΕΑΣ", "i̇lkay", "st00001"];

/** Each workspace whose `latest_seen` is known and not what its machines say (schema.ts): none, ever. */
export const drift = async (directory: J): Promise<J[]> => plain(await directory.sqlRows(`SELECT id, latest_seen, (SELECT COALESCE(MAX(CASE WHEN s.last_seen > 0 THEN s.last_seen END), 0)
  FROM station_members sm JOIN stations s ON s.id = sm.station WHERE sm.workspace = workspaces.id AND (sm.rig IS NULL OR sm.rig = 1)) AS machines
  FROM workspaces WHERE latest_seen IS NOT NULL AND latest_seen IS NOT machines`));

/** The workspaces' pages by activity (`filter`), `limit` at a time, are the console's list of the whole. */
export async function activeAsCore(h: J, directory: J, filter: string, limit: number, label: string) {
  const now = h.now();
  const whole = { workspaces: plain(await directory.adminWorkspaces()) };
  const expected = list("workspaces", whole, "", filter === "all" ? null : filter, null, 1_000_000, now);
  const read = await pages(directory, "workspaces", { filter }, limit);
  const made = pagedView(list("workspaces", pagesValue("workspaces", read), "", null, expected.sort, 1_000_000, now), read.at(-1)!);
  assert.equal(expected.sort, "active", label);
  assert.deepEqual(made.rows, expected.rows, `${label} ${filter} limit=${limit}`);
  assert.deepEqual({ ...made, rows: [] }, { ...expected, rows: [], more: false }, `${label} ${filter} limit=${limit}`);
}
