import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { codexTokenAdmit, codexTokenFromAuth, mintCodexToken } from "../src/accounts/codex-token.ts";
import type { Profile } from "../src/sessions/config.ts";

const temps: string[] = [];
function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `stf-codex-token-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

function fakeJwt(claims: Record<string, unknown>): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

function writeAuth(home: string, access: string, idTok: string, refresh: string, accountId: string): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(
    join(home, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: { access_token: access, id_token: idTok, refresh_token: refresh, account_id: accountId },
    }),
  );
}

function makeProfile(home: string, over: Partial<Profile> = {}): Profile {
  return {
    id: "cx1",
    name: "Codex Test",
    runtime: "codex",
    access: { kind: "subscription" },
    home,
    enabled: true,
    ...over,
  } as Profile;
}

test("codexTokenAdmit enforces read-only, 404, 400, 409, and workspace scoping", () => {
  const local = makeProfile("/tmp/cx1", { workspaces: ["ws-ok"] } as Partial<Profile>);
  const pool = makeProfile("/tmp/cx-pool", { share: { borrowed: true, origin: "pool", workspaces: ["ws-ok"] } } as Partial<Profile>);
  const disabled = makeProfile("/tmp/cx-off", { enabled: false });
  const claude = makeProfile("/tmp/cc1", { runtime: "claude" });
  const apiKey = makeProfile("/tmp/cx-k", { access: { kind: "api-provider" } as any });

  assert.equal(codexTokenAdmit(local, "cx1", { role: "viewer", workspace: "ws-ok" }, "ws-home")?.status, 403);
  assert.equal(codexTokenAdmit(undefined, "missing", { role: "member", workspace: "ws-ok" }, "ws-home")?.status, 404);
  assert.equal(codexTokenAdmit(claude, "cc1", { role: "member", workspace: "ws-ok" }, "ws-home")?.status, 400);
  assert.equal(codexTokenAdmit(apiKey, "cx-k", { role: "member", workspace: "ws-ok" }, "ws-home")?.status, 400);
  assert.equal(codexTokenAdmit(disabled, "cx-off", { role: "member", workspace: "ws-ok" }, "ws-home")?.status, 409);
  assert.equal(codexTokenAdmit(local, "cx1", { role: "member", workspace: "ws-denied" }, "ws-home")?.status, 403);
  assert.equal(codexTokenAdmit(pool, "cx-pool", { role: "member", workspace: "ws-denied" }, "ws-home")?.status, 403);
  assert.equal(codexTokenAdmit(local, "cx1", { role: "member", workspace: "ws-ok" }, "ws-home"), null);
  assert.equal(codexTokenAdmit(pool, "cx-pool", { role: "member", workspace: "ws-ok" }, "ws-home"), null);
});

test("codexTokenFromAuth returns strict whitelist without refresh_token or id_token", () => {
  const access = fakeJwt({ exp: 1900000000, sub: "sub-acc", email: "fallback@example.com" });
  const idTok = fakeJwt({ "https://api.openai.com/profile": { email: "lin@example.com" }, sub: "sub-id" });
  const { payload, hasRefresh } = codexTokenFromAuth({
    tokens: { access_token: access, id_token: idTok, refresh_token: "SECRET_REFRESH", account_id: "acct_1" },
  });
  assert.equal(hasRefresh, true);
  assert.deepEqual(Object.keys(payload).sort(), ["access_token", "account_id", "email", "expires_at_ms", "sub"]);
  assert.equal(payload.email, "lin@example.com");
  assert.equal(payload.sub, "sub-acc");
  assert.equal(payload.account_id, "acct_1");
  assert.equal(payload.expires_at_ms, 1900000000 * 1000);
  const raw = JSON.stringify(payload);
  assert.equal(raw.includes("refresh_token"), false);
  assert.equal(raw.includes("id_token"), false);
  assert.equal(raw.includes("SECRET_REFRESH"), false);
});

test("mintCodexToken handles fresh hit, forceRefresh rotation, missing/expired 401, running renew, and borrowed lend", async () => {
  const now = 1_800_000_000_000;
  const freshExp = Math.floor((now + 3_600_000) / 1000);
  const expiredExp = Math.floor((now - 60_000) / 1000);
  const home = tempDir("local");
  const access1 = fakeJwt({ exp: freshExp, sub: "s1", email: "lin@example.com" });
  const access2 = fakeJwt({ exp: freshExp + 3600, sub: "s1", email: "lin@example.com" });
  const idTok = fakeJwt({ email: "lin@example.com" });
  writeAuth(home, access1, idTok, "REFRESH_1", "acct_1");

  let fetchCalls = 0;
  const hit = await mintCodexToken(makeProfile(home), false, {
    env: {},
    now: () => now,
    fetchImpl: (async () => {
      fetchCalls += 1;
      throw new Error("should not fetch on fresh cache hit");
    }) as typeof fetch,
  });
  assert.equal(hit.status, 200);
  assert.equal(fetchCalls, 0);
  assert.equal(hit.ok, true);
  if (hit.ok) {
    assert.equal(hit.body.access_token, access1);
    assert.equal(JSON.stringify(hit.body).includes("REFRESH_1"), false);
  }

  // forceRefresh uses codexRenewRunning when an app-server is already running.
  let runningCalled = false;
  const viaRunning = await mintCodexToken(makeProfile(home), true, {
    env: {},
    now: () => now,
    codexRenewRunning: async () => {
      runningCalled = true;
      writeAuth(home, access2, idTok, "REFRESH_2", "acct_1");
      return true;
    },
    fetchImpl: (async () => {
      throw new Error("must not race token endpoint when running app-server renewed");
    }) as typeof fetch,
  });
  assert.equal(runningCalled, true);
  assert.equal(viaRunning.status, 200);
  assert.equal(viaRunning.ok, true);
  if (viaRunning.ok) assert.equal(viaRunning.body.access_token, access2);

  // forceRefresh without running app-server hits token endpoint and updates auth.json without leaking refresh_token.
  const viaHttp = await mintCodexToken(makeProfile(home), true, {
    env: {},
    now: () => now,
    codexRenewRunning: async () => false,
    fetchImpl: (async () =>
      new Response(JSON.stringify({ access_token: access1, refresh_token: "REFRESH_3", id_token: idTok }), { status: 200 })) as typeof fetch,
  });
  assert.equal(viaHttp.status, 200);
  assert.equal(viaHttp.ok, true);
  if (viaHttp.ok) {
    assert.equal(viaHttp.body.access_token, access1);
    assert.equal(JSON.stringify(viaHttp.body).includes("REFRESH_3"), false);
  }
  assert.equal(JSON.parse(readFileSync(join(home, "auth.json"), "utf8")).tokens.refresh_token, "REFRESH_3");

  // Expired token with refused renewal returns 401.
  writeAuth(home, fakeJwt({ exp: expiredExp }), "", "BAD_REFRESH", "acct_1");
  const refused = await mintCodexToken(makeProfile(home), false, {
    env: {},
    now: () => now,
    fetchImpl: (async () => new Response("{}", { status: 401 })) as typeof fetch,
  });
  assert.equal(refused.status, 401);

  // Missing auth.json returns 401.
  const missing = await mintCodexToken(makeProfile(tempDir("missing")), false, { env: {}, now: () => now });
  assert.equal(missing.status, 401);

  // Borrowed profile cache hit and forceRefresh through lendCodex.
  const bHome = tempDir("borrowed");
  writeAuth(bHome, access1, idTok, "lent-by-another-station", "acct_b");
  const bProf = makeProfile(bHome, { share: { borrowed: true, origin: "pool", workspaces: ["ws-ok"] } } as Partial<Profile>);
  const bHit = await mintCodexToken(bProf, false, { env: {}, now: () => now });
  assert.equal(bHit.status, 200);
  const bOffline = await mintCodexToken(bProf, true, {
    env: {},
    now: () => now,
    lendCodex: async () => {
      throw new Error("host unreachable");
    },
  });
  assert.equal(bOffline.status, 503);
  const bRevoked = await mintCodexToken(bProf, true, {
    env: {},
    now: () => now,
    lendCodex: async () => {
      throw new Error("login has expired: refresh_token_revoked");
    },
  });
  assert.equal(bRevoked.status, 401);
  let sawRejected = false;
  const bRefreshed = await mintCodexToken(bProf, true, {
    env: {},
    now: () => now,
    lendCodex: async (_p, rejected) => {
      sawRejected = rejected;
      writeAuth(bHome, access2, idTok, "lent-by-another-station", "acct_b");
      return (freshExp + 3600) * 1000;
    },
  });
  assert.equal(sawRejected, true);
  assert.equal(bRefreshed.status, 200);
  assert.equal(bRefreshed.ok, true);
  if (bRefreshed.ok) assert.equal(bRefreshed.body.access_token, access2);
});

test("mintCodexToken never falls back to direct OAuth refresh when running app-server renew throws", async () => {
  const now = 1_800_000_000_000;
  const freshExp = Math.floor((now + 3_600_000) / 1000);
  const home = tempDir("single-writer");
  const access1 = fakeJwt({ exp: freshExp, sub: "s1", email: "lin@example.com" });
  const access2 = fakeJwt({ exp: freshExp + 3600, sub: "s1", email: "lin@example.com" });
  const idTok = fakeJwt({ email: "lin@example.com" });
  writeAuth(home, access1, idTok, "REFRESH_ORIG", "acct_1");
  const authPath = join(home, "auth.json");
  const originalAuth = readFileSync(authPath, "utf8");

  let fetchCalls = 0;
  const countFetch = (async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ access_token: access2, refresh_token: "REFRESH_RACE", id_token: idTok }), { status: 200 });
  }) as typeof fetch;

  const transient = await mintCodexToken(makeProfile(home), true, {
    env: {},
    now: () => now,
    codexRenewRunning: async () => {
      throw new Error("rpc timeout");
    },
    fetchImpl: countFetch,
  });
  assert.equal(transient.ok, false);
  assert.equal(transient.status, 503);
  assert.equal(fetchCalls, 0);
  assert.equal(readFileSync(authPath, "utf8"), originalAuth);

  const authOver = await mintCodexToken(makeProfile(home), true, {
    env: {},
    now: () => now,
    codexRenewRunning: async () => {
      throw new Error("refresh_token_reused");
    },
    fetchImpl: countFetch,
  });
  assert.equal(authOver.ok, false);
  assert.equal(authOver.status, 401);
  assert.equal(fetchCalls, 0);
  assert.equal(readFileSync(authPath, "utf8"), originalAuth);

  // When no app-server is running (returns false), direct OAuth refresh proceeds normally.
  const direct = await mintCodexToken(makeProfile(home), true, {
    env: {},
    now: () => now,
    codexRenewRunning: async () => false,
    fetchImpl: countFetch,
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.status, 200);
  assert.equal(fetchCalls, 1);
  assert.equal(JSON.parse(readFileSync(authPath, "utf8")).tokens.refresh_token, "REFRESH_RACE");
});
