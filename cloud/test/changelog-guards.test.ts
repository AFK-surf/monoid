import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { harness } from "./harness.ts";

type Harness = Awaited<ReturnType<typeof harness>>;
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

async function key() {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const id = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const sign = async (message: string) => hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));
  return { id, sign };
}

async function workspace(h: Harness) {
  const aliceTokens = await h.login("alice");
  const alice = h.as(aliceTokens);
  const id = ((await (await alice("POST", "/v1/workspaces", { name: "Home" })).json()) as any).id as string;
  const enrollment = (await (await alice("POST", `/v1/workspaces/${id}/enrollments`, { name: "willow" })).json()) as any;
  const station = await key();
  const response = await h.fetch("/v1/stations/enroll", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      token: enrollment.token,
      station: station.id,
      signature: await station.sign(`stillfail-station-enroll-v1:${h.origin}:${enrollment.token}:${station.id}`),
    }),
  });
  assert.equal(response.status, 200);
  return { station };
}

async function signedPost(
  h: Harness,
  station: Awaited<ReturnType<typeof key>>,
  path: string,
  tag: string,
  body: string,
  extraHeaders: Record<string, string> = {},
) {
  const ts = h.now();
  const digest = createHash("sha256").update(body).digest("hex");
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-stillfail-station": station.id,
    "x-stillfail-ts": String(ts),
    "x-stillfail-signature": await station.sign(`${tag}:${h.origin}:${station.id}:${ts}:${digest}`),
    ...extraHeaders,
  };
  return h.fetch(path, { method: "POST", headers, body });
}

const sampleReport = (keyName: string) =>
  JSON.stringify({
    key: keyName,
    title: "修复验证",
    body: "复现步骤与现象说明。",
    area: "station",
    reporter: "Ada",
    context: { version: "0.1.1309", session: "chat:c-1", runtime: "claude" },
    logs: "ERROR: sample",
  });

test("cached GET /v1/changelog and POST /v1/feedback/fixed survive entries with missing or malformed fixes", async () => {
  const h = await harness({ changelogCacheSeconds: 30 });
  try {
    const { station } = await workspace(h);
    const reported = await signedPost(h, station, "/v1/feedback", "stillfail-station-feedback-v1", sampleReport("k-malformed"), {
      "x-stillfail-channel": "beta",
    });
    assert.equal(reported.status, 201);

    const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
    await bucket.put(
      "changelog.json",
      JSON.stringify([
        null,
        "invalid",
        { version: 1342, commit: "c", at: 3, text: ["无 fixes 字段"], parts: ["web"] },
        { version: 1341, commit: "b", at: 2, text: ["fixes 为 null"], fixes: null, parts: ["station"] },
        { version: 1340, commit: "a", at: 1, text: ["修复：修复验证"], fixes: [1, "FB-2", null, 3.5], parts: ["station"] },
      ]),
    );
    await bucket.put("station-beta.json", JSON.stringify({ build: 1340 }));

    // ServiceStatus.#buildChangelogResponse calls changelogFixesOf on beta; it must succeed and populate caches.
    const cl1 = await h.fetch("/v1/changelog", { headers: { "x-stillfail-channel": "beta" } });
    assert.equal(cl1.status, 200);
    const body1 = (await cl1.json()) as { entries: { version: number; fixes: number[] }[]; released: { station: number | null } };
    assert.deepEqual(
      body1.entries.map((e) => [e.version, e.fixes]),
      [
        [1342, []],
        [1341, []],
        [1340, [1]],
      ],
    );

    // Drain bucket calls from warm-up, then verify the second GET hits ServiceStatus/edge cache with 0 R2 reads.
    await h.failBucket();
    const cl2 = await h.fetch("/v1/changelog", { headers: { "x-stillfail-channel": "beta" } });
    assert.equal(cl2.status, 200);
    assert.deepEqual(await h.failBucket(), []);

    // POST /v1/feedback/fixed must return report #1 instead of crashing with 500 in changelogFixesOf.
    const fixedResp = await signedPost(h, station, "/v1/feedback/fixed", "stillfail-station-feedback-fixed-v1", JSON.stringify({ told: [] }));
    assert.equal(fixedResp.status, 200);
    const fixedBody = (await fixedResp.json()) as { fixed: { number: number; version: number; released: { station: number | null } }[] };
    assert.deepEqual(
      fixedBody.fixed.map((f) => [f.number, f.version, f.released.station]),
      [[1, 1340, 1340]],
    );
  } finally {
    await h.close();
  }
});

test("direct uncached POST /v1/feedback/fixed and stable changelog normalize missing fixes", async () => {
  const h = await harness({ changelogCacheSeconds: 0 });
  try {
    const { station } = await workspace(h);
    const reported = await signedPost(h, station, "/v1/feedback", "stillfail-station-feedback-v1", sampleReport("k-direct"));
    assert.equal(reported.status, 201);

    const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
    await bucket.put(
      "changelog-stable.json",
      JSON.stringify([{ version: 1340, commit: "s", at: 1, text: ["稳定版说明"], parts: ["station"] }]),
    );
    await bucket.put(
      "changelog.json",
      JSON.stringify([
        { version: 1341, commit: "b", at: 2, text: ["无 fixes"], parts: ["web"] },
        { version: 1340, commit: "a", at: 1, text: ["修复：修复验证"], fixes: [1], parts: ["station"] },
      ]),
    );
    await bucket.put("station.json", JSON.stringify({ build: 1340 }));

    const stableResp = await h.fetch("/v1/changelog");
    assert.equal(stableResp.status, 200);
    const stableBody = (await stableResp.json()) as { entries: { version: number; fixes: number[] }[] };
    assert.deepEqual(stableBody.entries.map((e) => [e.version, e.fixes]), [[1340, []]]);

    const fixedResp = await signedPost(h, station, "/v1/feedback/fixed", "stillfail-station-feedback-fixed-v1", JSON.stringify({ told: [] }));
    assert.equal(fixedResp.status, 200);
    const fixedBody = (await fixedResp.json()) as { fixed: { number: number; version: number }[] };
    assert.deepEqual(fixedBody.fixed.map((f) => [f.number, f.version]), [[1, 1340]]);
  } finally {
    await h.close();
  }
});

test("GET /v1/changelog falls back from empty or unparseable build to version and rejects unsafe integers", async () => {
  const h = await harness();
  try {
    const bucket = (await h.mf.getR2Bucket("RELEASES", "api")) as unknown as { put(key: string, value: string): Promise<unknown> };
    await bucket.put("changelog.json", JSON.stringify([]));
    await bucket.put("station-beta.json", JSON.stringify({ build: "", version: "0.1.1335" }));
    await bucket.put("web-beta.json", JSON.stringify({ build: "invalid", version: "0.1.1400" }));
    await bucket.put("android/beta/latest.json", JSON.stringify({ versionCode: "99999999999999999999" }));
    await bucket.put("mac/beta/latest.json", JSON.stringify({ versionCode: "0.1.1350" }));
    await bucket.put("win/beta/latest.json", JSON.stringify({ versionCode: 1345 }));

    const answer = await h.fetch("/v1/changelog", { headers: { "x-stillfail-channel": "beta" } });
    assert.equal(answer.status, 200);
    const { released } = (await answer.json()) as { released: Record<string, number | null> };
    assert.deepEqual(released, {
      station: 1335,
      android: null,
      macos: 1350,
      windows: 1345,
      desktop: 1345,
      web: 1400,
    });
  } finally {
    await h.close();
  }
});
