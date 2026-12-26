import assert from "node:assert/strict";
import { test } from "node:test";
import type { Route } from "../src/api/admin.ts";
import { Refused, type Request } from "../src/api/request.ts";
import { pageRoutes, routes } from "../src/api/routes/logins.ts";
import type { Accounts } from "../src/accounts/index.ts";
import type { Logins } from "../src/logins/index.ts";
import { code } from "../src/ops/notice-code.ts";

const VIEWER = { sub: "u-1", email: "a@example.test", name: "Alice", role: "member", workspace: "ws-1", device: "d-1" };

async function dispatch(list: Route[], method: string, path: string, body?: unknown) {
  const r: Request = {
    method,
    path,
    query: [],
    headers: {},
    body: Buffer.from(body === undefined ? "" : JSON.stringify(body)),
    viewer: VIEWER,
    lang: "en",
  };
  for (const route of list) {
    const m = r.method === route.method ? route.pattern.exec(r.path) : null;
    if (m) return route.handle(r, m.slice(1));
  }
  throw new Error(`no route matched ${method} ${path}`);
}

test("machine-login routes decode malformed percent-encoded ids safely without returning 500 URIError", async () => {
  const seenIds: string[] = [];
  const fakeLogins = {
    logins: () => [],
    get: (id: string) => {
      seenIds.push(id);
      return null;
    },
    cancel: (id: string) => {
      seenIds.push(id);
      throw new Refused(404, "no such login");
    },
    answer: (id: string) => {
      seenIds.push(id);
      throw new Refused(404, "no such login");
    },
    again: async (id: string) => {
      seenIds.push(id);
      throw new Refused(404, "no such login");
    },
    toCode: async (id: string) => {
      seenIds.push(id);
      throw new Refused(404, "no such login");
    },
    callback: async (id: string) => {
      seenIds.push(id);
      throw new Refused(404, "no such login");
    },
  } as unknown as Logins;

  const list = routes(() => fakeLogins);
  const cases: Array<[string, string, unknown?]> = [
    ["GET", "/machine-logins/%E0%A4%A"],
    ["DELETE", "/machine-logins/%E0%A4%A"],
    ["POST", "/machine-logins/%ZZ/answer", { text: "1234" }],
    ["POST", "/machine-logins/%E0%A4%A/again", {}],
    ["POST", "/machine-logins/%E0%A4%A/code", {}],
    ["POST", "/machine-logins/%E0%A4%A/callback", { method: "GET", path: "/cb" }],
  ];
  for (const [method, path, body] of cases) {
    const ans = await dispatch(list, method, path, body);
    assert.equal(ans.status, 404, `${method} ${path} should return 404, not 500 URI malformed`);
    assert.deepEqual(JSON.parse((ans.body as Buffer).toString("utf8")), { error: "no such login" });
  }

  // Literal '+' stays '+', and '%2B'/'%20' decode as expected.
  seenIds.length = 0;
  const plusAns = await dispatch(list, "GET", "/machine-logins/a+b%2Bc%20d");
  assert.equal(plusAns.status, 404);
  assert.deepEqual(seenIds, ["a+b+c d"]);
});

test("pageRoutes decode malformed percent-encoded ids safely without returning 409 URIError", async () => {
  const fakeLogins = {
    openPage: async () => {
      throw new Refused(404, "no such login");
    },
  } as unknown as Logins;
  const fakeAccounts = {
    isConsoleOnly: () => false,
    profiles: () => [],
    hasPending: () => false,
    memberJob: () => null,
    logins: {
      openPage: async () => "screen-1",
    },
  } as unknown as Accounts;

  const list = pageRoutes(() => fakeLogins, () => fakeAccounts);

  const machineAns = await dispatch(list, "POST", "/machine-logins/%E0%A4%A/browser");
  assert.equal(machineAns.status, 404);
  assert.deepEqual(JSON.parse((machineAns.body as Buffer).toString("utf8")), { error: "no such login" });

  const profileAns = await dispatch(list, "POST", "/profiles/%E0%A4%A/login-browser");
  assert.equal(profileAns.status, 404);
  assert.match(JSON.parse((profileAns.body as Buffer).toString("utf8")).error, /^unknown profile /);

  const loginAns = await dispatch(list, "POST", "/logins/%ZZ/browser");
  assert.equal(loginAns.status, 404);
  assert.match(JSON.parse((loginAns.body as Buffer).toString("utf8")).error, /^no route POST /);
});

test("POST /machine-logins/:id/callback rejects empty method or path with 400 before invoking callback", async () => {
  let called = 0;
  const fakeLogins = {
    callback: async () => {
      called += 1;
      return { status: 200, headers: {}, body: "" };
    },
  } as unknown as Logins;

  const list = routes(() => fakeLogins);
  for (const body of [{ method: "", path: "/cb" }, { method: "GET", path: "" }, { method: "", path: "" }]) {
    const ans = await dispatch(list, "POST", "/machine-logins/login1/callback", body);
    assert.equal(ans.status, 400, `body=${JSON.stringify(body)}`);
    assert.deepEqual(JSON.parse((ans.body as Buffer).toString("utf8")), { error: "method and path" });
  }
  assert.equal(called, 0);
});

test("pageRoutes preserve errorCode and noCache on Refused errors", async () => {
  const fakeLogins = {
    openPage: async () => {
      throw new Refused(409, "not waiting", {
        noCache: true,
        errorCode: code("station.refused.login.noCodeWait"),
      });
    },
  } as unknown as Logins;

  const list = pageRoutes(() => fakeLogins, () => undefined);
  const ans = await dispatch(list, "POST", "/machine-logins/login1/browser");
  assert.equal(ans.status, 409);
  assert.equal(ans.noCache, true);
  assert.deepEqual(JSON.parse((ans.body as Buffer).toString("utf8")), {
    error: "not waiting",
    errorCode: { key: "station.refused.login.noCodeWait" },
  });
});
