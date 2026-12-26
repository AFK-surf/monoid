import assert from "node:assert/strict";
import test from "node:test";
import { clock, nowSeconds } from "../src/auth.ts";
import type { Directory } from "../src/directory.ts";
import type { Env } from "../src/env.ts";
import { beginGardenConnect, disconnectGarden, finishGardenConnect, gardenOrigin, MONOID_REQUESTED_ACCESS } from "../src/garden.ts";
import { harness } from "./harness.ts";

const GARDEN = "https://monoid.garden";
const ECHOED_ACCESS = MONOID_REQUESTED_ACCESS.map((g) => ({
  scope_kind: g.scope_kind,
  permissions: g.permissions.map((p) => (p.ref ? { action: p.action, ref: p.ref } : { action: p.action })),
  optional: Boolean(g.optional),
}));

async function withMockFetch(mock: typeof fetch, run: () => Promise<void>): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    await run();
  } finally {
    globalThis.fetch = original;
  }
}

function fakeDir(overrides: Record<string, unknown> = {}): DurableObjectStub<Directory> {
  return {
    gardenWorkspaceName: async () => ({ name: "Acme", expected_grant: null, expected_token_id: null }),
    gardenBeginGrant: async () => ({ saved: true }),
    gardenReadGrant: async () => ({ origin: GARDEN, device_code: "dev_1", sealed: "sealed_1" }),
    gardenDeleteGrant: async () => undefined,
    gardenConnect: async () => ({ saved: false, error: "garden_not_started" as const }),
    gardenDisconnect: async () => ({ garden: null, revoke: { origin: GARDEN, token_id: "tok_old", token: "mg_tok_old" } }),
    ...overrides,
  } as unknown as DurableObjectStub<Directory>;
}

/** Creates a Response whose body stream delays cancellation across microtasks (and optionally rejects on cancel). */
function deferredCancelResponse(init: ResponseInit, rejectCancel = false): { response: Response; settled: () => boolean } {
  let done = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    async cancel() {
      for (let i = 0; i < 6; i++) await Promise.resolve();
      done = true;
      if (rejectCancel) throw new Error("upstream stream reset");
    },
  });
  return { response: new Response(body, init), settled: () => done };
}

test("gardenOrigin falls back to the default origin when GARDEN_ORIGIN is empty or whitespace", () => {
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "" }), GARDEN);
  assert.equal(gardenOrigin({ GARDEN_ORIGIN: "   " }), GARDEN);
});

test("gardenJsonPost and revokeGardenToken await body cancellation and swallow cancel rejections", async () => {
  const env = {} as Env;
  const dir = fakeDir();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // 1. 3xx redirect in gardenJsonPost (deferred resolve + deferred reject).
    for (const rejectCancel of [false, true]) {
      const { response, settled } = deferredCancelResponse({ status: 302, headers: { location: `${GARDEN}/next` } }, rejectCancel);
      await withMockFetch(async () => response, async () => {
        const res = await beginGardenConnect(dir, "u1", "ws1", env);
        assert.ok(res instanceof Response);
        assert.equal(res.status, 502);
        assert.equal(settled(), true, `redirect cancel must settle before return (reject=${rejectCancel})`);
      });
    }

    // 2. Non-JSON response in gardenJsonPost (deferred resolve + deferred reject).
    for (const rejectCancel of [false, true]) {
      const { response, settled } = deferredCancelResponse({ status: 502, headers: { "content-type": "text/html" } }, rejectCancel);
      await withMockFetch(async () => response, async () => {
        const res = await beginGardenConnect(dir, "u1", "ws1", env);
        assert.ok(res instanceof Response);
        assert.equal(res.status, 502);
        assert.equal(settled(), true, `non-JSON cancel must settle before return (reject=${rejectCancel})`);
      });
    }

    // 3. DELETE response in revokeGardenToken via disconnectGarden (deferred resolve + deferred reject).
    for (const rejectCancel of [false, true]) {
      const { response, settled } = deferredCancelResponse({ status: 200, headers: { "content-type": "text/plain" } }, rejectCancel);
      await withMockFetch(async () => response, async () => {
        const res = await disconnectGarden(dir, "u1", "ws1");
        assert.deepEqual(res, { garden: null, revoked: true });
        assert.equal(settled(), true, `revoke cancel must settle before return (reject=${rejectCancel})`);
      });
    }

    // Allow any unawaited rejected promises to surface on the next microtask turn.
    await Promise.resolve();
    await Promise.resolve();
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("gardenJsonPost accepts RFC 6839 +json media types such as application/problem+json", async () => {
  let deleted = 0;
  const dir = fakeDir({
    gardenDeleteGrant: async () => {
      deleted++;
    },
  });

  await withMockFetch(
    async () =>
      new Response(JSON.stringify({ error: "authorization_pending" }), {
        status: 400,
        headers: { "content-type": "application/problem+json; charset=utf-8" },
      }),
    async () => {
      const res = await finishGardenConnect(dir, "u1", "ws1");
      assert.ok(res instanceof Response);
      assert.equal(res.status, 202);
      assert.deepEqual(await res.json(), { status: "pending" });
    },
  );

  await withMockFetch(
    async () =>
      new Response(JSON.stringify({ error: "access_denied" }), {
        status: 400,
        headers: { "content-type": "application/problem+json" },
      }),
    async () => {
      const res = await finishGardenConnect(dir, "u1", "ws1");
      assert.ok(res instanceof Response);
      assert.equal(res.status, 409);
      assert.deepEqual(await res.json(), { error: "garden_denied" });
      assert.equal(deleted, 1);
    },
  );
});

test("beginGardenConnect ignores sub-second expires_in values instead of creating an already-expired grant", async (t) => {
  const fixedNow = 1_800_000_000;
  const originalNow = clock.now;
  clock.now = () => fixedNow * 1000;
  t.after(() => {
    clock.now = originalNow;
  });

  const env = {} as Env;
  const recorded: number[] = [];
  const dir = fakeDir({
    gardenBeginGrant: async (_sub: string, _ws: string, input: { expires_at: number }) => {
      recorded.push(input.expires_at);
      return { saved: true };
    },
  });

  // 1. Sub-second expires_in alone falls back to DEFAULT_GRANT_TTL_SEC (600s).
  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          device_code: "dev_subsec_1",
          user_code: "SUB1-0001",
          verification_uri_complete: `${GARDEN}/device?user_code=SUB1-0001`,
          expires_in: 0.5,
          requested_access: ECHOED_ACCESS,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    async () => {
      const res = await beginGardenConnect(dir, "u1", "ws1", env);
      assert.ok(!(res instanceof Response));
      assert.equal(res.expires_at, fixedNow + 600);
    },
  );

  // 2. Sub-second expires_in falls through to a valid expires_at when provided.
  await withMockFetch(
    async () =>
      new Response(
        JSON.stringify({
          device_code: "dev_subsec_2",
          user_code: "SUB2-0002",
          verification_uri_complete: `${GARDEN}/device?user_code=SUB2-0002`,
          expires_in: 0.5,
          expires_at: fixedNow + 900,
          requested_access: ECHOED_ACCESS,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    async () => {
      const res = await beginGardenConnect(dir, "u1", "ws1", env);
      assert.ok(!(res instanceof Response));
      assert.equal(res.expires_at, fixedNow + 900);
    },
  );
  assert.deepEqual(recorded, [fixedNow + 600, fixedNow + 900]);

  // 3. End-to-end in Miniflare: sub-second expires_in must not make immediate /garden/finish fail as garden_expired.
  clock.now = originalNow;
  const h = await harness({
    garden: {
      respond: async (request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/v1/auth/device/start") {
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              device_code: "dev_mf_1",
              user_code: "MF01-0001",
              verification_uri_complete: `${GARDEN}/device?user_code=MF01-0001`,
              expires_in: 0.5,
              requested_access: ECHOED_ACCESS,
            }),
          };
        }
        return {
          status: 400,
          headers: { "content-type": "application/problem+json" },
          body: JSON.stringify({ error: "authorization_pending" }),
        };
      },
    },
  });
  t.after(() => h.close());

  const owner = h.as(await h.login("alice"));
  const ws = ((await (await owner("POST", "/v1/workspaces", { name: "Example" })).json()) as { id: string }).id;
  const started = await owner("POST", `/v1/workspaces/${ws}/garden/connect`);
  assert.equal(started.status, 200);
  const startedBody = (await started.json()) as { expires_at: number };
  assert.ok(startedBody.expires_at > nowSeconds() || startedBody.expires_at === h.now() + 600);
  assert.equal(startedBody.expires_at, h.now() + 600);

  const pending = await owner("POST", `/v1/workspaces/${ws}/garden/finish`);
  assert.equal(pending.status, 202);
  assert.deepEqual(await pending.json(), { status: "pending" });
});

test("finishGardenConnect revokes an unwanted Garden token even when gardenDeleteGrant throws", async () => {
  const revoked: Array<{ url: string; auth: string | null }> = [];
  const dir = fakeDir({
    gardenDeleteGrant: async () => {
      throw new Error("directory_unavailable");
    },
  });

  await withMockFetch(
    async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === "DELETE") {
        const headers = new Headers(init.headers);
        revoked.push({ url, auth: headers.get("authorization") });
        return new Response(null, { status: 204 });
      }
      return new Response(
        JSON.stringify({
          access_token: "mg_tok_unwanted_1",
          tenant_id: "ten_1",
          tenant_slug: "acme",
          principal_id: "prn_1",
          handle: "monoid-bot",
          token_id: "tok_unwanted_1",
          granted_access: [],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
    async () => {
      await assert.rejects(() => finishGardenConnect(dir, "u1", "ws1"), /directory_unavailable/);
      assert.deepEqual(revoked, [
        { url: `${GARDEN}/api/v1/tokens/tok_unwanted_1`, auth: "Bearer mg_tok_unwanted_1" },
      ]);
    },
  );
});
