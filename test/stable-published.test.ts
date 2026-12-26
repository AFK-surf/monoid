import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { FEEDS, ORIGINS, normalizeOrigins, parseArgs, parseBuild, publishedOn, verdict } from "../scripts/stable-published.ts";

const SCRIPT = fileURLToPath(new URL("../scripts/stable-published.ts", import.meta.url));

// FB-138: Publish stable ran twice for 0.1.13817 (2026-12-09); the second run built the Windows app anew and put other
// bytes under the names the first had published. A version on any app's feed of either cloud is never run again.

const fakeFetch = (feeds: Record<string, unknown>, broken: string[] = []) => {
  const asked: { url: string; init: RequestInit | undefined }[] = [];
  const get = (async (url: string, init?: RequestInit) => {
    asked.push({ url, init });
    if (broken.includes(url)) throw new Error("connect timeout");
    const feed = feeds[url];
    return feed === undefined ? new Response("{}", { status: 404 }) : Response.json(feed);
  }) as unknown as typeof fetch;
  return { get, asked };
};

test("a version on any app's feed of still.fail's or monoid's cloud is refused, naming them and the way to finish it", async () => {
  const { get, asked } = fakeFetch({
    "https://app.still.fail/releases/win/latest.json": { versionCode: 13817, versionName: "0.1.13817" },
    "https://app.monoid.build/releases/win/latest.json": { versionCode: 13817, versionName: "0.1.13817" },
    "https://app.still.fail/releases/mac/latest.json": { versionCode: 13622, versionName: "0.1.13622" },
  });
  const found = await publishedOn(13817, ORIGINS, get);
  assert.equal(asked.length, ORIGINS.length * FEEDS.length, "every stable feed of both clouds");
  assert.ok(asked.every(({ init }) => (init?.headers as Record<string, string>)["cache-control"] === "no-cache"));
  assert.deepEqual(found.published, ["https://app.monoid.build/releases/win/latest.json", "https://app.still.fail/releases/win/latest.json"]);
  const { code, said } = verdict(13817, found);
  assert.equal(code, 1);
  assert.match(said, /0\.1\.13817 is published already on .*app\.still\.fail\/releases\/win\/latest\.json/);
  assert.match(said, /Re-run failed jobs/);
});

test("only one cloud having it is enough; versionName alone counts", async () => {
  const { get } = fakeFetch({ "https://app.monoid.build/releases/android/latest.json": { versionName: "0.1.13817" } });
  assert.equal(verdict(13817, await publishedOn(13817, ORIGINS, get)).code, 1);
});

test("an older version everywhere goes on; a feed not read stops the run rather than guess", async () => {
  const older = Object.fromEntries(ORIGINS.flatMap((o) => FEEDS.map((f) => [`${o}/releases/${f}`, { versionCode: 13622, versionName: "0.1.13622" }])));
  assert.deepEqual(verdict(13817, await publishedOn(13817, ORIGINS, fakeFetch(older).get)), { code: 0, said: "0.1.13817 is on no app's feed yet" });
  const { get } = fakeFetch(older, ["https://app.monoid.build/releases/win-arm64/latest.json"]);
  const v = verdict(13817, await publishedOn(13817, ORIGINS, get, { sleep: async () => {} }));
  assert.equal(v.code, 2);
  assert.match(v.said, /win-arm64\/latest\.json \(connect timeout\)/);
});

test("corrupt, empty, non-object, or boolean-coerced 200 feed JSON fails closed into unread instead of passing", async () => {
  const { get } = fakeFetch({
    "https://app.still.fail/releases/mac/latest.json": {},
    "https://app.still.fail/releases/android/latest.json": [],
    "https://app.still.fail/releases/win/latest.json": { versionCode: true },
    "https://app.still.fail/releases/win-arm64/latest.json": null,
  });
  const found = await publishedOn(1, ["https://app.still.fail"], get);
  assert.deepEqual(found.published, []);
  assert.equal(found.unread.length, 4, `expected all 4 corrupt feeds in unread, got: ${JSON.stringify(found)}`);
  assert.equal(verdict(1, found).code, 2);
});

test("transient 502 and network failures are retried with non-OK response bodies canceled, while 403 fails fast", async () => {
  const calls = new Map<string, number>();
  let canceled = 0;
  const makeErrorResponse = (status: number) => {
    const res = new Response(`error ${status}`, { status });
    const origCancel = res.body!.cancel.bind(res.body);
    res.body!.cancel = (reason?: unknown) => {
      canceled++;
      return origCancel(reason);
    };
    return res;
  };
  const get = (async (url: string) => {
    const n = (calls.get(url) ?? 0) + 1;
    calls.set(url, n);
    if (url.endsWith("/mac/latest.json")) {
      return n === 1 ? makeErrorResponse(502) : Response.json({ versionCode: 13817, versionName: "0.1.13817" });
    }
    if (url.endsWith("/android/latest.json")) {
      if (n === 1) throw new Error("ECONNRESET");
      return Response.json({ versionCode: 13622, versionName: "0.1.13622" });
    }
    if (url.endsWith("/win/latest.json")) {
      return makeErrorResponse(403);
    }
    return makeErrorResponse(404);
  }) as unknown as typeof fetch;

  const found = await publishedOn(13817, ["https://app.still.fail"], get, { sleep: async () => {}, maxAttempts: 3 });

  assert.equal(calls.get("https://app.still.fail/releases/mac/latest.json"), 2, "502 should retry once and succeed");
  assert.equal(calls.get("https://app.still.fail/releases/android/latest.json"), 2, "network error should retry once and succeed");
  assert.equal(calls.get("https://app.still.fail/releases/win/latest.json"), 1, "403 should fail immediately without retry");
  assert.equal(canceled, 3, "every non-OK response body (502, 403, 404) should be canceled");
  assert.deepEqual(found.published, ["https://app.still.fail/releases/mac/latest.json"]);
  assert.equal(found.unread.length, 1);
  assert.match(found.unread[0]!, /win\/latest\.json \(HTTP 403\)/);
});

test("duplicate origins differing only by trailing slash are deduplicated", async () => {
  const { get, asked } = fakeFetch({
    "https://app.still.fail/releases/win/latest.json": { versionCode: 13817, versionName: "0.1.13817" },
  });
  const found = await publishedOn(13817, ["https://app.still.fail", "https://app.still.fail/"], get);
  assert.equal(asked.length, FEEDS.length);
  assert.deepEqual(found.published, ["https://app.still.fail/releases/win/latest.json"]);
});

test("CLI rejects non-decimal build numbers, unknown flags, and invalid origins with exit code 2", () => {
  for (const args of [
    ["0x10", "http://127.0.0.1:1"],
    ["1e3", "http://127.0.0.1:1"],
    ["13817.0", "http://127.0.0.1:1"],
    [" 13817 ", "http://127.0.0.1:1"],
    ["13817", "--bogus"],
    ["13817", "not-a-url"],
    ["13817", "ftp://app.still.fail"],
  ]) {
    const res = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
    assert.equal(res.status, 2, `expected exit 2 for args ${JSON.stringify(args)}, got status=${res.status} stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /usage:|invalid/i, `expected diagnostic stderr for args ${JSON.stringify(args)}, got ${res.stderr}`);
  }
});

test("parseBuild, normalizeOrigins, parseArgs, and publishedOn validate inputs and retry exhaustion cleanly", async () => {
  assert.equal(parseBuild("13817"), 13817);
  assert.throws(() => parseBuild("0"), /invalid build/);
  assert.throws(() => parseBuild("0x10"), /invalid build/);
  assert.deepEqual(normalizeOrigins(["https://app.still.fail///", "https://app.still.fail"]), ["https://app.still.fail"]);
  assert.throws(() => normalizeOrigins(["https://app.still.fail?x=1"]), /invalid origin/);
  assert.deepEqual(parseArgs(["13817"]), { build: 13817, origins: ORIGINS });
  assert.deepEqual(parseArgs(["13817", "https://example.test/"]), { build: 13817, origins: ["https://example.test"] });

  const sleeps: number[] = [];
  let attempts = 0;
  const always429 = (async (url: string) => {
    if (url.endsWith("/mac/latest.json")) {
      attempts++;
      return new Response("slow down", { status: 429 });
    }
    return Response.json({ versionCode: "13817" });
  }) as unknown as typeof fetch;
  const found = await publishedOn(13817, ["https://app.still.fail"], always429, {
    sleep: async (ms) => { sleeps.push(ms); },
    maxAttempts: 3,
  });
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [500, 1000]);
  assert.equal(found.published.length, 3);
  assert.deepEqual(found.unread, ["https://app.still.fail/releases/mac/latest.json (HTTP 429)"]);
  assert.equal(verdict(13817, found).code, 1);

  await assert.rejects(() => publishedOn(0, ORIGINS, always429), /invalid build/);
  await assert.rejects(() => publishedOn(13817, ORIGINS, always429, { maxAttempts: 0 }), /invalid maxAttempts/);
});
