// A failing place's backoff kept across restarts (replica/retry-gate.ts): read back as it was written, bound to how an
// S3 target is set, never longer than RETRY_MOST_MS from now whichever way the clock moved, nothing written while
// every place goes well, and the same file and fingerprint as the Pion station's (copies_retry_gate_test.pion).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { NormalizedS3Target } from "../src/replica/backup-config.ts";
import { RETRY_GATE_KEPT_MS, RETRY_GATE_MOST, RETRY_GATE_MOST_MS, RetryGate, retryGateFile, s3RetryFingerprint } from "../src/replica/retry-gate.ts";
import { dataDir } from "./replica-fakes.ts";

const T0 = 1_797_300_000_000;
const S3 = "ws1\ns3:r2";
const PEER = "ws1\nstation:peer";

/// The target both engines' tests take: its fingerprint is the same 64 hex digits in each.
const target: NormalizedS3Target = {
  ws: "ws1",
  legacy: true,
  id: "r2",
  name: "R2",
  endpoint: "https://s3.example.com",
  region: "us-east-1",
  bucket: "bucket-a",
  prefix: "pfx/one",
  forcePathStyle: true,
  accessKeyId: "AKIAEXAMPLE",
  secretAccessKey: "secret-example",
  encryptionKey: "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20",
  includeTranscripts: true,
};
const FP = "84a967539c6537918d14ade0efdb457150e032b80e6a66b53392d33b5f903315";

const read = (data: string) => JSON.parse(readFileSync(retryGateFile(data), "utf8"));

test("the S3 fingerprint is the Pion station's, byte for byte, and changes with every field", () => {
  assert.equal(s3RetryFingerprint(target), FP);
  assert.equal(s3RetryFingerprint({ ...target, secretAccessKey: "secret-changed" }), "0b6ce0223f8ba28e95de2a767a7a727d0e69290661df086e1b1a628f653ec872");
  // (a length is the UTF-8 bytes', as Pion's `to_bytes().length()`)
  assert.equal(
    s3RetryFingerprint({ ...target, prefix: "\u524d\u7f00", forcePathStyle: false, includeTranscripts: false }),
    "1a7ac78cd67a9cbac763227eae731099cc53b7c40744eba2f97c94a416aa9689",
  );
  const fields: Partial<NormalizedS3Target>[] = [
    { endpoint: "https://other.example.com" }, { region: "eu-west-1" }, { bucket: "bucket-b" }, { prefix: "pfx/two" },
    { forcePathStyle: false }, { accessKeyId: "AKIAOTHER" }, { secretAccessKey: "other" }, { encryptionKey: "ff".repeat(32) },
    { includeTranscripts: false },
  ];
  for (const f of fields) assert.notEqual(s3RetryFingerprint({ ...target, ...f }), FP, JSON.stringify(f));
  // (a name or id alone is not how it is set)
  assert.equal(s3RetryFingerprint({ ...target, name: "renamed", id: "other" }), FP);
});

test("a backoff is kept across restarts, doubling to RETRY_MOST_MS, and forgotten as the place goes well", async () => {
  const data = dataDir("gate");
  let gate = RetryGate.load(data, T0);
  const waits: number[] = [];
  let now = T0;
  for (let i = 0; i < 9; i++) {
    const e = gate.noteFailure(S3, FP, now);
    assert.equal(e.tries, i + 1);
    waits.push(e.nextAtMs - now);
    // (each restart reads back what the one before wrote)
    await gate.saved();
    gate = RetryGate.load(data, now);
    assert.deepEqual(gate.get(S3, FP, now), { tries: i + 1, nextAtMs: e.nextAtMs, fp: FP });
    now = e.nextAtMs;
  }
  assert.deepEqual(waits, [5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 320_000, 600_000, 600_000]);
  gate.noteFailure(PEER, "", now);
  await gate.saved();
  assert.deepEqual(Object.keys(read(data).entries), [S3, PEER]);
  assert.equal(read(data).v, 1);
  gate.noteSuccess(S3, now);
  gate.clear(PEER, now);
  await gate.saved();
  assert.deepEqual(read(data), { v: 1, entries: {} });
  assert.equal(RetryGate.load(data, now).get(S3, FP, now), undefined);
});

test("a target set anew is tried at once: a backoff kept for another fingerprint is none, and no secret is written", async () => {
  const data = dataDir("gate-fp");
  const gate = RetryGate.load(data, T0);
  gate.noteFailure(S3, FP, T0);
  gate.noteFailure(S3, FP, T0 + 5_000);
  await gate.saved();
  const text = readFileSync(retryGateFile(data), "utf8");
  for (const secret of [target.secretAccessKey, target.encryptionKey, target.accessKeyId]) assert.ok(!text.includes(secret));
  for (const changed of [{ secretAccessKey: "secret-changed" }, { endpoint: "https://other.example.com" }]) {
    const fp = s3RetryFingerprint({ ...target, ...changed });
    assert.equal(RetryGate.load(data, T0).get(S3, fp, T0 + 6_000), undefined);
    // (its next failure begins again at 5 s)
    const again = RetryGate.load(data, T0);
    assert.equal(again.noteFailure(S3, fp, T0 + 6_000).nextAtMs, T0 + 11_000);
    await again.saved();
  }
});

test("a wait read back is never longer than RETRY_MOST_MS from now, the clock stepped forward or back", () => {
  const data = dataDir("gate-clock");
  const gate = RetryGate.load(data, T0);
  for (let i = 0; i < 8; i++) gate.noteFailure(S3, FP, T0);
  assert.equal(gate.get(S3, FP, T0)!.nextAtMs, T0 + RETRY_GATE_MOST_MS);
  // (set back 2 hours: the retry is 2 h 10 min away by the clock, read as 10 min)
  const back = T0 - 2 * 3_600_000;
  assert.equal(gate.get(S3, FP, back)!.nextAtMs, back + RETRY_GATE_MOST_MS);
  // (set forward 2 hours: due at once, its tries kept)
  const fwd = T0 + 2 * 3_600_000;
  const e = gate.get(S3, FP, fwd)!;
  assert.equal(e.tries, 8);
  assert.ok(e.nextAtMs <= fwd);
  // (more than a day past: none)
  assert.equal(gate.get(S3, FP, T0 + RETRY_GATE_MOST_MS + RETRY_GATE_KEPT_MS + 1), undefined);
});

test("a missing, broken or foreign file is an empty table; while every place goes well nothing is written", async () => {
  const data = dataDir("gate-bad");
  const gate = RetryGate.load(data, T0);
  assert.equal(gate.get(S3, FP, T0), undefined);
  gate.noteSuccess(S3, T0);
  gate.clear(PEER, T0);
  await gate.saved();
  assert.equal(existsSync(retryGateFile(data)), false, "nothing written while nothing failed");
  mkdirSync(join(data, "replica"), { recursive: true });
  for (const bad of ["{not json", "[]", '{"v":2,"entries":{}}', '{"v":1,"entries":[]}']) {
    writeFileSync(retryGateFile(data), bad);
    assert.equal(RetryGate.load(data, T0).get(S3, FP, T0), undefined, bad);
  }
  // (entries not whole are dropped, the others kept)
  writeFileSync(retryGateFile(data), JSON.stringify({ v: 1, entries: {
    [S3]: { tries: 2, nextAtMs: T0 + 10_000, fp: FP },
    a: { tries: 0, nextAtMs: T0, fp: "" }, b: { tries: 1.5, nextAtMs: T0, fp: "" }, c: { tries: 1, nextAtMs: "x", fp: "" }, d: { tries: 1, nextAtMs: T0 },
  } }));
  const kept = RetryGate.load(data, T0);
  for (const k of ["a", "b", "c", "d"]) assert.equal(kept.get(k, "", T0), undefined, k);
  assert.deepEqual(kept.get(S3, FP, T0), { tries: 2, nextAtMs: T0 + 10_000, fp: FP });
});

test("the table keeps at most RETRY_GATE_MOST entries, the soonest due going first, and drops those a day past", async () => {
  const data = dataDir("gate-cap");
  const gate = RetryGate.load(data, T0);
  for (let i = 0; i < RETRY_GATE_MOST + 3; i++) gate.noteFailure(`ws\nstation:${i}`, "", T0 + i);
  await gate.saved();
  const keys = Object.keys(read(data).entries);
  assert.equal(keys.length, RETRY_GATE_MOST);
  for (let i = 0; i < 3; i++) assert.ok(!keys.includes(`ws\nstation:${i}`));
  const later = T0 + RETRY_GATE_KEPT_MS + 60_000;
  gate.noteFailure(PEER, "", later);
  await gate.saved();
  assert.deepEqual(Object.keys(read(data).entries), [PEER]);
});

test("a file the Pion station wrote is read as it was", () => {
  const data = dataDir("gate-pion");
  mkdirSync(join(data, "replica"), { recursive: true });
  // (copies_retry_gate_test.pion writes this, byte for byte)
  writeFileSync(retryGateFile(data), `{"v":1,"entries":{"ws1\\ns3:r2":{"tries":3,"nextAtMs":${T0 + 20_000},"fp":"${FP}"},"ws1\\nstation:peer":{"tries":1,"nextAtMs":${T0 + 5_000},"fp":""}}}`);
  const gate = RetryGate.load(data, T0);
  assert.deepEqual(gate.get(S3, s3RetryFingerprint(target), T0), { tries: 3, nextAtMs: T0 + 20_000, fp: FP });
  assert.deepEqual(gate.get(PEER, "", T0), { tries: 1, nextAtMs: T0 + 5_000, fp: "" });
});
