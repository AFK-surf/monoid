import assert from "node:assert/strict";
import test from "node:test";
import type { Env } from "../src/env.ts";
import { requestGeo, served } from "../src/guests.ts";
import { harness, type OutboundRequest } from "./harness.ts";

const SECRET = "s".repeat(40);
const GUEST = "https://guest.example.com";
const GUESTS = [{ origin: GUEST }];
const COUNTRY = "x-stillfail-forwarded-country";
const REGION = "x-stillfail-forwarded-region";
const FORWARDED = { "x-stillfail-forwarded-origin": GUEST, "x-stillfail-forward-secret": SECRET };
const MESSAGE = "This service is not available in your region due to U.S. sanctions and export control restrictions.";
const ID = "a".repeat(43);
const BROWSER = [
  ["GET", "/v1/auth/google/start"], ["GET", "/v1/auth/afk/start"], ["GET", "/v1/auth/apple/start"],
  ["GET", "/v1/auth/google/callback"], ["GET", "/v1/auth/afk/callback"],
  ["GET", "/v1/auth/apple/callback"], ["POST", "/v1/auth/apple/callback"],
  ["GET", `/v1/auth/login/${ID}`], ["POST", `/v1/auth/login/${ID}`],
  ["GET", `/v1/auth/device/${ID}`], ["POST", `/v1/auth/device/${ID}`],
] as const;
const API = ["/v1/auth/device", "/v1/auth/device/token", "/v1/auth/device/approve", "/v1/auth/token", "/v1/auth/password"];

test("only the designated regions receive a non-cacheable 451 on login", async () => {
  const h = await harness();
  try {
    for (const [country, regionCode] of [
      ["cu", null], ["IR", null], ["KP", null], ["SY", null], ["RU", null], ["ru", null], ["BY", null],
      ["UA", " 09 "], ["ua", "14"], ["UA", "40"], ["UA", "43"],
    ] as const) {
      for (const [method, path] of BROWSER) {
        const response = await h.mf.dispatchFetch(h.origin + path, { method, cf: { country, regionCode }, redirect: "manual" });
        assert.equal(response.status, 451, `${country}/${regionCode} ${method} ${path}`);
        assert.match(response.headers.get("content-type") ?? "", /^text\/html/);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.ok((await response.text()).includes(MESSAGE));
      }
      for (const path of API) {
        const response = await h.mf.dispatchFetch(h.origin + path, { method: "POST", cf: { country, regionCode } });
        assert.equal(response.status, 451, `${country}/${regionCode} POST ${path}`);
        assert.equal(response.headers.get("cache-control"), "no-store");
        assert.deepEqual(await response.json(), { error: "region_unavailable", message: MESSAGE });
      }
    }

    for (const [country, regionCode] of [
      ["CN", null], ["HK", null], ["MO", null], ["US", null], ["UA", null], ["UA", "30"],
      [null, null], ["", null], ["XX", null], ["T1", null], ["RUS", null],
    ] as const) {
      const cf = { country, regionCode };
      for (const [method, path] of [["GET", "/v1/auth/google/start"], ["POST", "/v1/auth/token"]]) {
        const response = await h.mf.dispatchFetch(h.origin + path, { method, cf, redirect: "manual" });
        assert.notEqual(response.status, 451, `${country}/${regionCode} ${method} ${path}`);
        await response.body?.cancel();
      }
    }

    for (const [method, path] of [
      ["GET", "/v1/auth/methods"], ["POST", "/v1/auth/logout"], ["POST", "/v1/auth/refresh"],
      ["POST", "/v1/auth/device/cancel"], ["POST", "/v1/auth/device/approve/revoke"],
      ["GET", "/v1/auth/done"], ["GET", "/v1/auth/device/complete"], ["GET", "/v1/auth/session"],
      ["GET", "/v1/auth/sessions"], ["GET", "/v1/auth/sessions/example"],
      ["GET", "/healthz"], ["GET", "/releases/android/latest.json"], ["GET", "/install.sh"],
    ]) {
      const direct = await h.mf.dispatchFetch(h.origin + path, { method, cf: { country: "US" } });
      const restricted = await h.mf.dispatchFetch(h.origin + path, { method, cf: { country: "RU" } });
      assert.equal(restricted.status, direct.status, `${method} ${path}`);
      assert.notEqual(restricted.status, 451);
      await direct.body?.cancel();
      await restricted.body?.cancel();
    }
  } finally {
    await h.close();
  }
});

test("login uses trusted forwarded geo, edge metadata, and then edge headers", async () => {
  const h = await harness({ guests: GUESTS, forwardSecret: SECRET });
  try {
    const status = async (headers: Record<string, string>, country: string | null, regionCode: string | null = null) => {
      const response = await h.mf.dispatchFetch(h.origin + "/v1/auth/token", {
        method: "POST", headers, cf: { country, regionCode },
      });
      await response.body?.cancel();
      return response.status;
    };
    assert.equal(await status({ ...FORWARDED, [COUNTRY]: "UA", [REGION]: "43" }, "US"), 451);
    assert.equal(await status({ ...FORWARDED, [COUNTRY]: "UA" }, "UA", "43"), 400);
    assert.equal(await status({ ...FORWARDED, [COUNTRY]: "CN" }, "RU"), 400);
    assert.equal(await status({ ...FORWARDED, [COUNTRY]: "US", "x-stillfail-forward-secret": "wrong" }, "RU"), 451);
    assert.equal(await status({ [COUNTRY]: "RU" }, "US"), 400);
    assert.equal(await status({ [REGION]: "43" }, "UA", "30"), 400);
    assert.equal(await status({ "cf-ipcountry": "RU" }, "US"), 400);
    assert.equal(await status({ "cf-ipcountry": "UA", "cf-region-code": "43" }, null), 451);
  } finally {
    await h.close();
  }
});

test("served strips internal geo headers for both trusted and untrusted requests", () => {
  const env = { GUESTS: JSON.stringify(GUESTS), FORWARD_SECRET: SECRET } as Env;
  for (const [auth, expectedCountry] of [
    [{}, null],
    [{ ...FORWARDED, "x-stillfail-forward-secret": "wrong" }, null],
    [{ ...FORWARDED, "x-stillfail-forwarded-origin": "https://unknown.example.com" }, null],
    [FORWARDED, "UA"],
  ] as const) {
    const request = served(new Request("https://cloud.example.com/v1/auth/token", {
      headers: { ...auth, [COUNTRY]: "UA", [REGION]: "40" } as Record<string, string>,
    }), env);
    assert.equal(request.headers.has(COUNTRY), false);
    assert.equal(request.headers.has(REGION), false);
    assert.deepEqual(requestGeo(request), { country: expectedCountry, regionCode: expectedCountry ? "40" : null });
  }
});

test("forward replaces incoming geo headers with edge geo only when a secret is configured", async () => {
  for (const forwardSecret of [SECRET, undefined]) {
    const received: OutboundRequest[] = [];
    const h = await harness({
      forwardTo: "https://cloud.example.com", forwardSecret,
      push: (request) => {
        received.push(request);
        return { status: 200, body: "{}" };
      },
    });
    try {
      const headers = { [COUNTRY]: "US", [REGION]: "30", "cf-ipcountry": "IR", "cf-region-code": "14" };
      for (const cf of [{ country: "UA", regionCode: "09" }, { country: null, regionCode: null }]) {
        const response = await h.mf.dispatchFetch(h.origin + "/v1/auth/token", { method: "POST", cf, headers });
        assert.equal(response.status, 200);
        await response.body?.cancel();
      }
      assert.deepEqual(received.map(({ headers }) => [headers[COUNTRY], headers[REGION]]), forwardSecret ?
        [["UA", "09"], ["IR", "14"]] : [[undefined, undefined], [undefined, undefined]]);
    } finally {
      await h.close();
    }
  }
});
