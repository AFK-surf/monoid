// The codes beside a backup's and a copy keeper's refusals (plan §8.2): a setting a person gets wrong is said in the
// requester's words with its key; a shape the app never sends keeps its English as the cause beside a generic code;
// a keeper's refusal that another station matches by its words keeps them, its key beside them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Refused } from "../src/mesh/bus.ts";
import { tr } from "../src/ops/i18n.ts";
import { CodedRefusal, errorCodeOf } from "../src/ops/notice-code.ts";
import { applyBackupUpdate, normalizeS3Target } from "../src/replica/backup-config.ts";
import type { FolderPlace } from "../src/replica/places.ts";
import { DISK_LOW_REFUSAL, serve } from "../src/replica/peers.ts";
import { NotEmpty } from "../src/replica/restore.ts";
import { HOME } from "./replica-fakes.ts";

const thrown = (f: () => unknown): unknown => {
  try {
    f();
  } catch (e) {
    return e;
  }
  return assert.fail("it was not refused");
};

test("a backup setting a person gets wrong is refused in the requester's words, with its key", () => {
  const speed = thrown(() => applyBackupUpdate({}, { uploadMbps: -3 }, "zh"));
  assert.ok(speed instanceof CodedRefusal);
  assert.deepEqual(errorCodeOf(speed), { key: "station.refused.copy.uploadSpeedInvalid" });
  assert.equal((speed as Error).message, tr("zh", "station.refused.copy.uploadSpeedInvalid"));
  const target = { id: "a", name: "x", endpoint: "http://example.com", bucket: "bkt", accessKeyId: "ak", secretAccessKey: "sk", encryptionKey: "0".repeat(64) };
  const https = thrown(() => normalizeS3Target(target, 0, "ja"));
  assert.deepEqual(errorCodeOf(https), { key: "station.refused.copy.endpointHttps" });
  assert.equal((https as Error).message, tr("ja", "station.refused.copy.endpointHttps"));
  assert.deepEqual(errorCodeOf(thrown(() => applyBackupUpdate({}, { s3: [{ ...target, endpoint: "https://example.com", name: "" }] }, "en"))), { key: "station.refused.copy.targetNameRequired" });
});

test("a backup setting's shape the app never sends keeps its English beside the generic code", () => {
  const e = thrown(() => applyBackupUpdate({}, { mode: "sometimes" }, "zh"));
  assert.equal((e as Error).message, 'mode must be "auto" or "manual"');
  assert.deepEqual(errorCodeOf(e), { key: "station.refused.badRequest", args: { status: 400 } });
});

test("a copy is taken back only into a new station: said with its key", () => {
  assert.deepEqual(errorCodeOf(new NotEmpty()), { key: "station.refused.copy.notEmpty" });
});

test("a keeper refusing copies keeps the words other stations match, its key beside them", async () => {
  const A = "a".repeat(64);
  const B = "b".repeat(64);
  const base = { place: {} as FolderPlace, inWorkspace: () => true, hello: () => [] };
  const put = { method: "replica.put", workspace: HOME, origin: A, kind: "head", name: "x" };
  const off = await serve({ ...base, acceptOthers: () => false })(A, put).then(() => assert.fail("taken"), (e: unknown) => e);
  assert.ok(off instanceof Refused);
  assert.equal(off.message, "not accepting copies");
  assert.deepEqual(off.code, { key: "station.refused.copy.notAccepting" });
  const low = await serve({ ...base, diskLow: () => true })(A, put).then(() => assert.fail("taken"), (e: unknown) => e);
  assert.ok(low instanceof Refused && low.message === DISK_LOW_REFUSAL);
  assert.deepEqual(low.code, { key: "station.refused.copy.diskLow" });
  const foreign = await serve({ ...base, inWorkspace: () => false })(B, put).then(() => assert.fail("taken"), (e: unknown) => e);
  assert.ok(foreign instanceof Refused);
  assert.deepEqual(foreign.code, { key: "station.move.why.notStationOfWs" });
  const unknown = await serve(base)(A, { method: "replica.nothing", workspace: HOME }).then(() => assert.fail("taken"), (e: unknown) => e);
  assert.ok(unknown instanceof Refused && /no such replica request/.test(unknown.message), "old stations are told apart by these words");
  assert.deepEqual(unknown.code, { key: "station.refused.notImplemented" });
});

test("PUT /copies/settings and POST /copies/s3/test answer the requester's words with the key", async () => {
  const { routes } = await import("../src/api/routes/copies.ts");
  const config = { raw: () => ({}), updateSoon: async () => {} };
  const all = routes({ copies: {} as never, retire: {} as never, starts: false, config: config as never });
  const post = async (method: string, path: string, body: unknown, lang: "zh" | "en" | "ja") => {
    const route = all.find((x) => x.method === method && x.pattern.test(path))!;
    const a = await route.handle({ method, path, query: [], headers: {}, body: Buffer.from(JSON.stringify(body)), viewer: { workspace: "ws", email: "a@x.com", sub: "a", role: "owner" }, lang } as never, []);
    return { status: a.status, body: JSON.parse(String(a.body)) };
  };
  const speed = await post("PUT", "/copies/settings", { uploadMbps: -1 }, "zh");
  assert.equal(speed.status, 400);
  assert.deepEqual(speed.body.errorCode, { key: "station.refused.copy.uploadSpeedInvalid" });
  assert.equal(speed.body.error, tr("zh", "station.refused.copy.uploadSpeedInvalid"));
  const shape = await post("PUT", "/copies/settings", { mode: "sometimes" }, "zh");
  assert.equal(shape.body.error, 'mode must be "auto" or "manual"');
  assert.deepEqual(shape.body.errorCode, { key: "station.refused.badRequest", args: { status: 400 } });
  const https = await post("POST", "/copies/s3/test", { endpoint: "http://example.com", bucket: "bkt", accessKeyId: "ak", secretAccessKey: "sk", name: "x" }, "ja");
  assert.deepEqual(https.body.errorCode, { key: "station.refused.copy.endpointHttps" });
  assert.equal(https.body.error, tr("ja", "station.refused.copy.endpointHttps"));
});
