import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { earlierOf, mergeDeltas, tarEntries } from "../scripts/release-deltas.ts";
import { MLDSA87_SPKI_PREFIX_HEX } from "../shared/release-keys.ts";
import { keyId, verifyFeed } from "../shared/release-signed.ts";

const sha = (c: string) => c.repeat(64);
const MLDSA87_SPKI_PREFIX = Buffer.from(MLDSA87_SPKI_PREFIX_HEX, "hex");

function makeKeys() {
  const ed = generateKeyPairSync("ed25519");
  const edRaw = Buffer.from(ed.publicKey.export({ format: "jwk" }).x as string, "base64url").toString("base64");
  const edId = keyId(edRaw);

  const pq = generateKeyPairSync("ml-dsa-87");
  const pqSpki = pq.publicKey.export({ format: "der", type: "spki" });
  const pqRaw = pqSpki.subarray(MLDSA87_SPKI_PREFIX.length).toString("base64");
  const pqEntry = `ml-dsa-87:${pqRaw}`;
  const pqId = keyId(pqEntry);

  const hybridTrusted = new Map([
    [edId, edRaw],
    [pqId, pqEntry],
  ]);
  const pqOnlyTrusted = new Map([[pqId, pqEntry]]);

  const signFeed = (build: number, mode: "legacy" | "hybrid" | "pq-only", builds: Record<string, { sha256: string; size: number }> = {}) => {
    const words = {
      kind: "stillfail-station-release",
      version: `0.1.${build}`,
      build,
      commit: sha("1").slice(0, 40),
      node: "",
      builds,
    };
    const bytes = Buffer.from(JSON.stringify(words));
    const release = bytes.toString("base64");
    const edSig = sign(null, bytes, ed.privateKey).toString("base64");
    const pqSig = sign(null, bytes, pq.privateKey).toString("base64");
    if (mode === "legacy") {
      return { version: words.version, release, signature: edSig, key: edId };
    }
    if (mode === "pq-only") {
      return {
        version: words.version,
        release,
        signatures: [{ alg: "ml-dsa-87", key: pqId, sig: pqSig }],
      };
    }
    return {
      version: words.version,
      release,
      signature: edSig,
      key: edId,
      signatures: [
        { alg: "ed25519", key: edId, sig: edSig },
        { alg: "ml-dsa-87", key: pqId, sig: pqSig },
      ],
    };
  };

  return { hybridTrusted, pqOnlyTrusted, signFeed };
}

function tarHeader(name: string, size: number, type: string): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, Math.min(100, Buffer.byteLength(name)), "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "ascii");
  return h;
}

function tarBlock(header: Buffer, data: Buffer): Buffer {
  const padLen = (512 - (data.length % 512)) % 512;
  return Buffer.concat([header, data, Buffer.alloc(padLen)]);
}

function paxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (Buffer.byteLength(`${len}${body}`) !== len) len = Buffer.byteLength(`${len}${body}`);
  return Buffer.from(`${len}${body}`, "utf8");
}

test("earlierOf preserves hybrid signatures, keeps signatures-only releases, and rejects malformed signatures", () => {
  const { hybridTrusted, pqOnlyTrusted, signFeed } = makeKeys();
  const f7Pq = signFeed(7, "pq-only");
  const f8Hybrid = signFeed(8, "hybrid");
  const f9Hybrid = { ...signFeed(9, "hybrid"), earlier: [f8Hybrid, f7Pq] };

  const out = earlierOf(10, f9Hybrid, 10);
  assert.deepEqual(out.map((e) => e.version), ["0.1.9", "0.1.8", "0.1.7"]);
  // Hybrid entries keep their ML-DSA-87 signatures and verify under hybrid trust sets.
  assert.equal(verifyFeed(out[0], hybridTrusted).build, 9);
  assert.equal(verifyFeed(out[1], hybridTrusted).build, 8);
  // Signatures-only entries stay intact and verify under PQ-only trust sets.
  assert.equal(verifyFeed(out[2], pqOnlyTrusted).build, 7);
  assert.equal("signature" in out[2]!, false);

  // Legacy-only feeds retain exact legacy key set without adding an undefined signatures field.
  const f6Legacy = signFeed(6, "legacy");
  const legacyOut = earlierOf(7, f6Legacy, 10);
  assert.deepEqual(Object.keys(legacyOut[0]!), ["version", "release", "signature", "key"]);

  // Malformed signatures or partial legacy fields are rejected.
  const badEntries = [
    { ...f8Hybrid, signatures: [] },
    { ...f8Hybrid, signatures: [{ alg: "ml-dsa-87", key: "k" }] },
    { version: "0.1.8", release: f8Hybrid.release, signature: f8Hybrid.signature },
  ];
  for (const bad of badEntries) {
    assert.deepEqual(earlierOf(10, bad, 10), []);
  }
});

test("mergeDeltas merges earlier newest-first across platform fragments without stale clobbering and preserves hybrid signatures", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "release-deltas-merge-earlier-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const { hybridTrusted, pqOnlyTrusted, signFeed } = makeKeys();
  const darwinSha = sha("a");
  const winSha = sha("b");
  const feed102 = signFeed(102, "hybrid", {
    "darwin-arm64": { sha256: darwinSha, size: 1000 },
    "win32-x64": { sha256: winSha, size: 1000 },
  });
  writeFileSync(join(dir, "station-beta.json"), `${JSON.stringify(feed102)}\n`);

  const e101Hybrid = signFeed(101, "hybrid");
  const e100Hybrid = signFeed(100, "hybrid");
  const e100Legacy = signFeed(100, "legacy");
  const e99Pq = signFeed(99, "pq-only");

  // darwin-arm64 saw newer published build 101 + 100 (with an extra unexpected property on 101).
  writeFileSync(
    join(dir, "station-beta.deltas.darwin-arm64.json"),
    `${JSON.stringify({
      platform: "darwin-arm64",
      earlier: [{ ...e101Hybrid, unexpected: "strip-me" }, e100Hybrid],
      deltas: [
        {
          from: 101,
          file: `station/archive/beta/102-${darwinSha}-darwin-arm64.from-101-${sha("c").slice(0, 16)}.delta`,
          sha256: sha("d"),
          size: 50,
          base: sha("c"),
        },
      ],
    })}\n`,
  );

  // win32-x64 sorts after darwin-arm64 and observed stale published build 100 (legacy-only) + 99 (PQ-only).
  writeFileSync(
    join(dir, "station-beta.deltas.win32-x64.json"),
    `${JSON.stringify({
      platform: "win32-x64",
      earlier: [e100Legacy, e99Pq],
      deltas: [
        {
          from: 100,
          file: `station/archive/beta/102-${winSha}-win32-x64.from-100-${sha("e").slice(0, 16)}.delta`,
          sha256: sha("f"),
          size: 60,
          base: sha("e"),
        },
      ],
    })}\n`,
  );

  const res = mergeDeltas(dir);
  assert.deepEqual(res.warnings, []);
  const merged = JSON.parse(readFileSync(join(dir, "station-beta.json"), "utf8"));
  assert.deepEqual(merged.earlier.map((e: { version: string }) => e.version), ["0.1.101", "0.1.100"]);
  assert.equal("unexpected" in merged.earlier[0], false);
  // Both 101 and 100 retain hybrid ML-DSA-87 signatures despite the later stale legacy-only fragment.
  assert.equal(verifyFeed(merged.earlier[0], hybridTrusted).build, 101);
  assert.equal(verifyFeed(merged.earlier[1], hybridTrusted).build, 100);

  // A PQ-only earlier entry merges cleanly without warnings.
  writeFileSync(
    join(dir, "station-beta.deltas.win32-x64.json"),
    `${JSON.stringify({ platform: "win32-x64", earlier: [e99Pq], deltas: [] })}\n`,
  );
  const res2 = mergeDeltas(dir);
  assert.deepEqual(res2.warnings, []);
  const merged2 = JSON.parse(readFileSync(join(dir, "station-beta.json"), "utf8"));
  assert.equal(merged2.earlier.length, 2);
  assert.equal(verifyFeed(e99Pq, pqOnlyTrusted).build, 99);
});

test("tarEntries honors PAX size extended headers without misaligning subsequent entries", () => {
  const payload = Buffer.alloc(600);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 31) & 0xff;
  const paxData = Buffer.concat([
    paxRecord("path", "stillfail/pax-sized.bin"),
    paxRecord("size", String(payload.length)),
  ]);
  const afterData = Buffer.from("stillfail-after-pax\n", "utf8");
  const tar = Buffer.concat([
    tarBlock(tarHeader("PaxHeader", paxData.length, "x"), paxData),
    // ustar size field is 0; true size comes from PAX size=600.
    tarBlock(tarHeader("ignored-short-name", 0, "0"), payload),
    tarBlock(tarHeader("stillfail/after.txt", afterData.length, "0"), afterData),
    Buffer.alloc(1024),
  ]);

  const entries = tarEntries(tar);
  assert.equal(entries.length, 2);
  assert.equal(entries[0]!.name, "stillfail/pax-sized.bin");
  assert.equal(entries[0]!.data.length, 600);
  assert.equal(
    createHash("sha256").update(entries[0]!.data).digest("hex"),
    createHash("sha256").update(payload).digest("hex"),
  );
  assert.equal(entries[1]!.name, "stillfail/after.txt");
  assert.equal(entries[1]!.data.toString("utf8"), "stillfail-after-pax\n");
});
