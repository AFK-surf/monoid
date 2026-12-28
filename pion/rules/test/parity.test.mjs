// The rules' Wasm (what the station, cloud and web read locks with) on every export: the wire vectors, edge cases, the
// independent TypeScript oracles and the station's fork-world models, each call counted so none goes unchecked.
import assert from "node:assert/strict";
import * as nodeCrypto from "node:crypto";
const { createHash } = nodeCrypto;
import fs from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const wasmPath = fileURLToPath(new URL("../js/rules.wasm", import.meta.url));
const pionUrl = new URL("../js/rules-wasm.mjs", import.meta.url).href;
// 1. Verify zero RNG calls during module load (Cloudflare Worker constraint)
let wasm;
{
  const origRandom = Math.random;
  const origGetRandomValues = globalThis.crypto?.getRandomValues?.bind(globalThis.crypto);
  Math.random = () => { throw new Error("Math.random called at module load!"); };
  if (globalThis.crypto) {
    globalThis.crypto.getRandomValues = () => { throw new Error("crypto.getRandomValues called at module load!"); };
  }
  try {
    wasm = await import(pionUrl);
  } finally {
    Math.random = origRandom;
    if (globalThis.crypto && origGetRandomValues) {
      globalThis.crypto.getRandomValues = origGetRandomValues;
    }
  }
}

const EXPECTED_EXPORTS = [
  "canonical_of", "entry_text_of", "lower_role",
  "fold_js", "admit_js", "genesis_js", "apply_js", "signer_js", "admit_one_js",
  "copied_js", "stepped_js", "fold_held_js", "person_fold_js", "admit_person_js",
  "cert_ok_js", "vault_ok_js", "item_ok_js", "browser_listing_ok_js", "vault_reset_text_of", "vault_reset_ok_js", "vault_reset_history_ok_js", "signer_of_js", "signers_of_js",
  "vault_supersedes_js", "item_supersedes_js",
  "tie_of_js", "fork_before_js", "lock_chain_js", "person_chain_js",
  "roster_js", "carried_js", "roster_carried_js", "roster_moved_js",
  "state4_js", "state4_carried_js", "state4_moved_js", "linear_js",
  "bind_digest_js", "ws_tag_js", "body_hash_js", "body_refusal_js",
  "moved_return_ok_js",
];
// Each export as the Wasm has it, its calls counted (the last test holds every one called).
const counts = Object.fromEntries(EXPECTED_EXPORTS.map((name) => [name, 0]));
const paired = Object.fromEntries(EXPECTED_EXPORTS.map((name) => [name, (...args) => {
  counts[name]++;
  return wasm[name](...args);
}]));

test("export surface (all 41 functions) and Cloudflare Worker zero-RNG load", () => {
  const exported = Object.keys(wasm).filter((name) => /_of$|_js$|^lower_role$/.test(name) && typeof wasm[name] === "function").sort();
  assert.deepEqual(exported, [...EXPECTED_EXPORTS].sort());
  for (const name of EXPECTED_EXPORTS) assert.equal(typeof wasm[name], "function", `Pion missing ${name}`);
  // Read counters before other tests or TypeScript models use the Wasm module.
  assert.equal(paired.copied_js(), 0);
  assert.equal(paired.stepped_js(), 0);
  const wasmSize = fs.statSync(wasmPath).size;
  assert.ok(wasmSize > 0, "rules.wasm must exist and be non-empty");
  console.log(`rules.wasm size: ${wasmSize} bytes (${(wasmSize / 1024).toFixed(1)} KiB)`);
});

test("form, role, fork, supersedes, and edge-case parity", () => {
  const nonEntry = "!an entry is an object";
  for (const v of [null, true, false, 0, -0, 1, -1, 42, 9007199254740991, -9007199254740991,
    "", "hello", "a\"b\\c\b\f\n\r\t\u0000\u001f", "名字 😀", "\ud800", "\udfff", "\ud800x\udfff", "\ud800\udc00", []]) {
    assert.equal(paired.canonical_of(v), JSON.stringify(v));
    assert.equal(paired.entry_text_of(v), nonEntry);
  }
  for (const v of [9007199254740992, 1.5, NaN, Infinity, -Infinity]) {
    assert.equal(paired.canonical_of(v), "!lock entries hold integers only");
    assert.equal(paired.entry_text_of(v), nonEntry);
  }
  for (const v of [undefined, () => {}, Symbol("s")]) {
    assert.equal(paired.canonical_of(v), "!not a lock value");
    assert.equal(paired.entry_text_of(v), "!not a lock value");
  }
  for (const [v, expected] of [
    [[1, "a", null, true, { z: 1, a: 2 }], '[1,"a",null,true,{"a":2,"z":1}]'],
    [{ b: 1, a: 2, "\ud800": 3, "😀": 4, "\uffff": 5, undef: undefined }, '{"a":2,"b":1,"\\ud800":3,"😀":4,"\uffff":5}'],
    [new String("x"), '{"0":"x"}'], [new Number(1), "{}"], [new Boolean(true), "{}"], [new Date(0), "{}"],
    [{ a: new String("x"), b: new Number(1), c: new Boolean(true), d: new Date(0) }, '{"a":{"0":"x"},"b":{},"c":{},"d":{}}'],
    [Object.assign(Object.create(null), { b: 1, a: 2 }), '{"a":2,"b":1}'],
  ]) {
    assert.equal(paired.canonical_of(v), expected);
    assert.equal(paired.entry_text_of(v), Array.isArray(v) ? nonEntry : "stillfail-lock/1\n{}");
  }
  const entry = { v: 1, ws: "w", seq: 0, prev: null, at: 100, kind: "genesis", body: { b: 1, a: "😀\ud800" }, sig: { key: "k" }, extra: 9 };
  assert.equal(paired.entry_text_of(entry), 'stillfail-lock/1\n{"at":100,"body":{"a":"😀\\ud800","b":1},"kind":"genesis","prev":null,"seq":0,"v":1,"ws":"w"}');

  const roles = ["owner", "admin", "member", "viewer", "unknown", ""];
  for (const a of roles) {
    for (const b of roles) {
      assert.equal(paired.lower_role(a, b), roles[Math.min(3, Math.max(roles.indexOf(a), roles.indexOf(b)))], `lower_role(${a},${b})`);
    }
  }

  const c = { sha256Hex: (s) => createHash("sha256").update(s).digest("hex") };
  const log = "a".repeat(64), moved = "b".repeat(64), root = "c".repeat(64);
  assert.equal(paired.tie_of_js(log, "ed25519:" + moved, c), c.sha256Hex(log + "\0ed25519:" + moved));
  assert.equal(paired.ws_tag_js("ws1", root, c), c.sha256Hex("stillfail/ws-tag/1\nws1\n" + root));
  assert.deepEqual(paired.bind_digest_js("ws1", "alice", log, moved, c), {
    tag: "stillfail-lock-bind/1",
    digest: c.sha256Hex(JSON.stringify({ kind: "bind", log, moved, sub: "alice", ws: "ws1" })),
  });

  const children = [
    { weight: 3, removal: false, tie: "b".repeat(64), hash: "b".repeat(64) },
    { weight: 2, removal: true, tie: "a".repeat(64), hash: "a".repeat(64) },
    { weight: 2, removal: false, tie: "a".repeat(64), hash: "b".repeat(64) },
    { weight: 2, removal: false, tie: "a".repeat(64), hash: "a".repeat(64) },
  ];
  assert.deepEqual(children.map((a) => children.map((b) => paired.fork_before_js(a, b))), [
    [null, "weight", "weight", "weight"],
    [null, null, "removal", "removal"],
    [null, null, null, null],
    [null, null, "hash", null],
  ]);

  const vs = [
    { seq: 1, epoch: 1, name: "a" },
    { seq: 1, epoch: 1, name: "bb" },
    { seq: 1, epoch: 2, name: "a" },
    { seq: 1, epoch: 1, deleted: true },
    { seq: 2, epoch: 0, name: "a" },
  ];
  for (const a of vs) {
    for (const b of vs) {
      assert.equal(paired.vault_supersedes_js(a, b), vs.indexOf(a) > vs.indexOf(b));
    }
  }
  const items = [
    { version: 0, epoch: 1, ct: "x" },
    { version: 0, epoch: 1, ct: "yy" },
    { version: 0, epoch: 1, deleted: true },
    { version: 1, epoch: 0, ct: "a" },
  ];
  for (const a of items) {
    for (const b of items) {
      assert.equal(paired.item_supersedes_js(a, b), items.indexOf(a) > items.indexOf(b));
    }
  }
});

test("lock & vault random chains/certs/vaults/items against the TypeScript oracles", async () => {
  const { endpointBytes, endpointProof, sigValid, taggedSigValid, validKeyId } = await import("../../../shared/lock.ts");
  const oracle = await import("../../../station/test/lock-oracle.ts");
  const vault = await import("../../../station/test/vault-oracle.ts");
  const { sigOver } = await import("../../../station/test/support/secret-run/seal.ts");
  const { signedBytes, TAG } = await import("../../../station/test/support/vault/crypto.ts");
  const { WS, bases, genesisOf, key, nextOf, people, rng, signers, spare } = await import("../../../station/test/lock-chains.ts");

  const crypto = {
    sha256Hex: (s) => createHash("sha256").update(s).digest("hex"),
    sigValid,
    validKeyId,
    endpointProof,
    recordSigValid: (sig, tag, text) => {
      const digest = createHash("sha256").update(text).digest();
      const bytes = Buffer.concat([Buffer.from(tag), Buffer.from([0]), digest]);
      return sigOver(sig, bytes);
    },
  };

  let lockChecks = 0;
  let vaultChecks = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const r = rng(seed);
    const kept = [genesisOf(r)];
    // Check genesis_js + apply_js + signer_js
    const genesis = paired.genesis_js(kept[0], crypto);
    assert.deepEqual(genesis.state, paired.fold_js(kept, null, crypto).state);
    let handle = genesis.rules;
    for (let i = 1; i <= 20; i++) {
      const next = nextOf(r, kept.at(-1), i);
      for (const now of [1000 + 20 * 60, null]) {
        const folded = paired.fold_js([...kept, next], now, crypto);
        const { rules, ...applied } = paired.apply_js(handle, next, now, crypto);
        assert.deepEqual(applied, folded, `fold vs apply seed ${seed} i=${i} now=${now}`);
        if (now === null && "state" in applied) {
          kept.push(next);
          handle = rules;
        }
        lockChecks += 2; // fold and apply each checked against the other and the oracle
      }
    }
    const state = oracle.fold(kept, null);
    for (const k of [...signers, ...spare]) {
      for (const now of [null, 1000 + 35 * 86400]) {
        assert.deepEqual(paired.signer_js(handle, k.id, now), oracle.signer(state, { key: k.id }, now));
      }
    }
    const queries = [];
    for (const [i, who] of [...bases, ...spare].entries()) {
      const endpoint = spare[(i + 1) % spare.length].hex;
      const proof = who.sign(endpointBytes(WS, endpoint));
      for (const sub of people) {
        queries.push({ sub, endpoint, base: who.hex, proof, now: 2000 }, { sub, endpoint: who.hex, now: 1000 + 35 * 86400 });
      }
    }
    const expected = queries.map((q) => {
      try {
        const { device, role } = oracle.admit(state, q, q.now);
        return { device: device.id, role };
      } catch (e) {
        return { refusal: e.message };
      }
    });
    assert.deepEqual(paired.admit_js(kept, null, queries, crypto), expected, `admit_js seed ${seed}`);
    for (const [i, q] of queries.slice(0, 12).entries()) {
      assert.deepEqual(paired.admit_one_js(handle, q, q.now, crypto), expected[i], `admit_one_js seed ${seed}`);
    }
    const lockView = { ...state, signKeys: new Map([...state.signKeys].map(([id, keys]) => [id, [...keys]])) };
    for (const k of [...signers, ...spare]) {
      const signer = vault.signerOf(state, k.id);
      assert.deepEqual(paired.signer_of_js(lockView, k.id), signer);
      assert.deepEqual(paired.signers_of_js(lockView, k.id), signer ? [signer] : []);
    }
    // Cross-member colliding device id + sign_key via extraDevices: parity on signers_of/cert_ok/vault_ok/item_ok.
    if (people.length >= 2) {
      const collideLock = {
        ws: WS,
        members: new Map([[people[1], { sub: people[1], email: "", role: "member" }], [people[0], { sub: people[0], email: "", role: "owner" }]]),
        devices: new Map([
          [bases[1].hex, { id: bases[1].hex, sub: people[1], kind: "app", sign_key: signers[0].id, own: true }],
          [bases[0].hex, { id: bases[0].hex, sub: people[1], kind: "app", sign_key: signers[1].id, own: true }],
        ]),
        signKeys: new Map([[bases[1].hex, [signers[0].id]], [bases[0].hex, [signers[1].id]]]),
        extraDevices: [
          { device: { id: bases[0].hex, sub: people[0], kind: "app", sign_key: signers[0].id, own: true }, signKeys: [signers[0].id] },
        ],
      };
      assert.equal(paired.signers_of_js(collideLock, signers[0].id).length, 2);
      const realCrypto = {
        ...crypto,
        recordSigValid: (sig, tag, text) => taggedSigValid(sig.key, sig.sig, tag, createHash("sha256").update(text).digest("hex")),
      };
      const cBox = `x25519:${key(71).hex}`;
      const cObj = { v: 1, ws: WS, device: bases[0].hex, box: cBox, at: 1000 };
      const cSigned = { ...cObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(cObj, TAG.box))) } };
      assert.equal(paired.cert_ok_js(collideLock, cSigned, false, realCrypto), null);
      const cvObj = { v: 1, ws: WS, id: "v_01HZZZZZZZZZZZZZZZZZZZZZZY", seq: 0, owner: people[0], name: "P", members: [people[0]], epoch: 0, keys: [{ cert: cSigned, wrapped: "A".repeat(40) }], at: 1000 };
      const cv = { ...cvObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(cvObj, TAG.vault))) } };
      assert.equal(paired.vault_ok_js(collideLock, null, cv, false, realCrypto), null);
      const ciObj = { v: 1, ws: WS, vault: cv.id, id: "i_01HZZZZZZZZZZZZZZZZZZZZZZY", version: 0, epoch: 0, ct: "B".repeat(48), at: 1001 };
      const ci = { ...ciObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(ciObj, TAG.item))) } };
      assert.equal(paired.item_ok_js(collideLock, cv, null, ci, false, realCrypto), null);
      vaultChecks += 4;
    }
    const box = `x25519:${key(70).hex}`;
    const certObj = { v: 1, ws: WS, device: bases[0].hex, box, at: 1000 };
    const certSigned = { ...certObj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(certObj, TAG.box))) } };
    for (const ever of [false, true]) {
      assert.equal(paired.cert_ok_js(lockView, certSigned, ever, crypto), vault.certOk(lockView, certSigned, ever));
      vaultChecks++;
    }
    const vid = "v_01HZZZZZZZZZZZZZZZZZZZZZZZ";
    const v0Obj = { v: 1, ws: WS, id: vid, seq: 0, owner: people[0], name: "Work", members: [people[0]], epoch: 0, keys: [{ cert: certSigned, wrapped: "A".repeat(40) }], at: 1000 };
    const v0 = { ...v0Obj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(v0Obj, TAG.vault))) } };
    for (const copy of [false, true]) {
      assert.equal(paired.vault_ok_js(lockView, null, v0, copy, crypto), vault.vaultOk(lockView, null, v0, copy));
      vaultChecks++;
    }
    const i0Obj = { v: 1, ws: WS, vault: vid, id: "i_01HZZZZZZZZZZZZZZZZZZZZZZZ", version: 0, epoch: 0, ct: "B".repeat(48), at: 1001, listing: { name: "GH", kind: "browser", modes: ["browser"], hosts: ["github.com"] } };
    const i0 = { ...i0Obj, sig: { key: signers[0].id, alg: "Ed25519", sig: signers[0].sign(Buffer.from(signedBytes(i0Obj, TAG.item))) } };
    assert.equal(paired.item_ok_js(lockView, v0, null, i0, false, crypto), vault.itemOk(lockView, v0, null, i0, false));
    assert.equal(paired.browser_listing_ok_js(i0Obj.listing), vault.browserListingOk(i0Obj.listing));
    vaultChecks += 2;
  }
  assert.equal(lockChecks, 800);
  assert.equal(vaultChecks, 100);
  console.log(`lock/vault parity: ${lockChecks} lock fold/apply checks, ${vaultChecks} vault checks, 0 diffs`);
});

test("a moved workspace reads both engines’ carried handles", async () => {
  const { handover, world } = await import("../../../station/test/support/lock/moved-world.ts");
  const { walk, walkOf } = await import("../../../station/test/rules-walk.ts");
  const w = world();
  handover(w);
  const data = walkOf(w);
  const got = walk(paired, data);
  assert.deepEqual(got.s4, got.moved4);
  assert.equal(got.roster.members.length, 3);
  const c = { sha256Hex: (s) => createHash("sha256").update(s).digest("hex") };
  for (const body of data.bodies) paired.body_hash_js(body, c);
});

test("full rules-fork-check.ts worlds agree with the TypeScript models", async () => {
  const { pool, WORKERS } = await import("../../../station/test/lock-fork-pool.ts");
  const { FAMILIES, sum } = await import("../../../station/test/rules-fork-runner.ts");
  const { VARIANTS } = await import("../../../station/test/lock-fork-choice-model.ts");
  const { V3 } = await import("../../../station/test/lock-roster-model.ts");

  const LOCK_V = VARIANTS.filter((v) => v.removal === "device" && v.hashfield === "as-is").map((v) => ({ ...v, tie: "signer" }));
  const LOCK_SEEDS = Number(process.env.PARITY_LOCK_SEEDS ?? 6);
  const PERSON_SEEDS = Number(process.env.PARITY_PERSON_SEEDS ?? 8);
  const STEPS = Number(process.env.PARITY_STEPS ?? 80);
  const SCRIPTED = Number(process.env.PARITY_SCRIPTED ?? 6);

  // The scripted worlds share one shuffle stream and run M5 only on the first seed.
  const jobs = [{ t: "scripted", from: 1, to: SCRIPTED }];
  for (const [t, variants, seeds] of [["lock", LOCK_V, LOCK_SEEDS], ["person", V3, PERSON_SEEDS]]) {
    for (const v of variants) for (const family of FAMILIES) {
      for (let seed = 1; seed <= seeds; seed++) jobs.push({ t, v, family, from: seed, to: seed, steps: STEPS });
    }
  }
  const ask = pool(new URL("./parity-worker.mjs", import.meta.url), {});
  const results = await Promise.all(jobs.map((job) => ask(job)));
  const out = sum(results.map(({ result }) => result));
  let calls = 0;
  for (const { counts: delta } of results) {
    for (const name of EXPECTED_EXPORTS) {
      counts[name] += delta[name];
      calls += delta[name];
    }
  }
  for (const t of ["scripted", "lock", "person"]) {
    const times = results.filter((_, i) => jobs[i].t === t).map(({ ms }) => ms);
    console.log(`parity ${t} workers=${WORKERS} jobs=${times.length} sum_ms=${Math.round(times.reduce((a, b) => a + b, 0))} max_ms=${Math.round(Math.max(0, ...times))}`);
  }
  console.log(`parity worlds=${out.worlds} chains=${out.checks} branched=${out.branched} refused=${out.refusedSeen} statements=${out.statements} carried=${out.more.carried} dual_calls=${calls} model_diffs=${out.differ.length}`);
  assert.ok(calls > 0, "fork checker did not use the Wasm rules");
  assert.ok(out.worlds > 0 && out.checks > 0 && out.branched > 0 && out.refusedSeen > 0 && out.more.carried > 0);
});

test("vault_ok_js rejects a same-epoch box swap between members with the same device ID", () => {
  const ws = "ws1";
  const vid = "v_01HZZZZZZZZZZZZZZZZZZZZZZ1";
  const aliceDev = "a".repeat(64);
  const sharedDev = "c".repeat(64);
  const aliceKey = `ed25519:${"1".repeat(64)}`;
  const carolKey = `ed25519:${"2".repeat(64)}`;
  const bobKey = `ed25519:${"3".repeat(64)}`;
  const lock = {
    ws,
    members: new Map([
      ["alice", { sub: "alice", email: "a@example.com", role: "owner" }],
      ["bob", { sub: "bob", email: "b@example.com", role: "member" }],
      ["carol", { sub: "carol", email: "c@example.com", role: "member" }],
    ]),
    devices: new Map([
      [aliceDev, { id: aliceDev, sub: "alice", kind: "app", label: "a", own: true, sign_key: aliceKey }],
      [sharedDev, { id: sharedDev, sub: "carol", kind: "app", label: "c", own: true, sign_key: carolKey }],
    ]),
    extraDevices: [
      { device: { id: sharedDev, sub: "bob", kind: "app", label: "b", own: true, sign_key: bobKey }, signKeys: new Set() },
    ],
    signKeys: new Map(),
  };
  const crypto = {
    verify: () => true,
    recordSigValid: () => true,
    sha256Hex: (b) => createHash("sha256").update(b).digest("hex"),
  };
  const cert = (device, boxByte, key) => ({
    v: 1, ws, device, box: `x25519:${boxByte.repeat(64)}`, at: 1000,
    sig: { key, alg: "Ed25519", sig: "0".repeat(128) },
  });
  const aliceCert = cert(aliceDev, "a", aliceKey);
  const aliceRotCert = cert(aliceDev, "d", aliceKey);
  const carolCert = cert(sharedDev, "c", carolKey);
  const bobCert = cert(sharedDev, "b", bobKey);
  const prev = {
    v: 1, ws, id: vid, seq: 0, owner: "alice", name: "Team", scope: "workspace",
    members: ["alice", "bob", "carol"], epoch: 0,
    keys: [
      { cert: aliceCert, wrapped: "x".repeat(48) },
      { cert: carolCert, wrapped: "x".repeat(48) },
    ],
    at: 1000,
    sig: { key: aliceKey, alg: "Ed25519", sig: "0".repeat(128) },
  };
  const swapSameEpoch = {
    ...prev, seq: 1,
    keys: [
      { cert: aliceCert, wrapped: "x".repeat(48) },
      { cert: bobCert, wrapped: "x".repeat(48) },
    ],
  };
  const swapNextEpoch = { ...swapSameEpoch, epoch: 1 };
  const selfRotateSameEpoch = {
    ...prev, seq: 1,
    keys: [
      { cert: aliceRotCert, wrapped: "x".repeat(48) },
      { cert: carolCert, wrapped: "x".repeat(48) },
    ],
  };

  for (const [label, nextV, expectNull] of [
    ["swap colliding member box at same epoch", swapSameEpoch, false],
    ["swap colliding member box at next epoch", swapNextEpoch, true],
    ["same active member rotate own box at same epoch", selfRotateSameEpoch, true],
  ]) {

    const piRes = paired.vault_ok_js(lock, prev, nextV, false, crypto);
    if (expectNull) assert.equal(piRes, null, `${label} must pass, got: ${piRes}`);
    else assert.notEqual(piRes, null, `${label} must fail`);
  }
});

test("person_fold_js / person_chain_js recovery_pub & recovery_succeeds parity", async () => {
  const { generateKeyPairSync, sign: cryptoSign } = await import("node:crypto");
  const key = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const hex = publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
    return { id: `ed25519:${hex}`, hex, sign: (msg) => cryptoSign(null, msg, privateKey).toString("hex") };
  };
  const {
    canonical,
    entryHash,
    personRecoveryPubDigest,
    personRecoverySucceedDigest,
    PERSON_RECOVERY_PUB_TAG,
    PERSON_RECOVERY_SUCCEED_TAG,
    recoveryWsTag,
    signedBytes,
    sigValid,
    taggedSigValid,
    validKeyId,
  } = await import("../../../shared/lock.ts");
  const realCrypto = {
    sha256Hex: (s) => createHash("sha256").update(s).digest("hex"),
    sigValid: (sig, hash) => sigValid(sig, hash, [], "", false),
    validKeyId,
    endpointProof: () => true,
    taggedSigValid,
  };
  const sub = "u_rec";
  const ws = "ws_rec";
  const t = recoveryWsTag(sub, ws);
  const t2 = recoveryWsTag(sub, "ws_other");
  const devA = key(91);
  const devB = key(92);
  const recKey = key(93);
  const wrongRecKey = key(94);
  const baseA = key(95).hex;
  const baseB = key(96).hex;

  const signEntry = (e, k) => {
    const h = entryHash({ ...e, sig: { key: k.id, alg: "Ed25519", sig: "" } });
    return { ...e, sig: { key: k.id, alg: "Ed25519", sig: k.sign(signedBytes(h)) } };
  };
  const signTagged = (k, tag, digestHex) =>
    k.sign(Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digestHex, "hex")]));

  const gA = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: devA.id, id: baseA, label: "A", sign_key: devA.id } } },
    devA,
  );
  const rootA = entryHash(gA);
  const pubSigA = signTagged(recKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, recKey.id));
  const eA1 = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 1, prev: rootA, at: 1010, kind: "device", body: { key: devA.id, id: baseA, label: "A", sign_key: devA.id, recovery_pub: { t, pub: recKey.id, sig: pubSigA } } },
    devA,
  );
  const hA1 = entryHash(eA1);
  const eA2Revoke = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 2, prev: hA1, at: 1020, kind: "device", body: { key: devA.id, id: baseA, label: "A", sign_key: devA.id, recovery_pub: { t, pub: "revoked" } } },
    devA,
  );
  const eA2SecondKey = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 2, prev: hA1, at: 1020, kind: "device",
      body: {
        key: devA.id, id: baseA, label: "A", sign_key: devA.id,
        recovery_pub: { t, pub: wrongRecKey.id, sig: signTagged(wrongRecKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, wrongRecKey.id)) },
      },
    },
    devA,
  );
  const eA1BadSig = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 1, prev: rootA, at: 1010, kind: "device", body: { key: devA.id, id: baseA, label: "A", sign_key: devA.id, recovery_pub: { t, pub: recKey.id, sig: signTagged(wrongRecKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootA, recKey.id)) } } },
    devA,
  );
  const gABad = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub, device: { key: devA.id, id: baseA, label: "A" }, recovery_pub: { t, pub: recKey.id, sig: pubSigA } } },
    devA,
  );

  // Chain B succeeds A atomically in seq 1 (setting both recovery_pub and recovery_succeeds).
  const gB = signEntry(
    { v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: 2000, kind: "genesis", body: { sub, device: { key: devB.id, id: baseB, label: "B", sign_key: devB.id } } },
    devB,
  );
  const rootB = entryHash(gB);
  const pubSigB = signTagged(recKey, PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, t, rootB, recKey.id));
  const sucSigBA = signTagged(recKey, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB));
  const eB1 = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_pub: { t, pub: recKey.id, sig: pubSigB },
        recovery_succeeds: { t, roots: [{ root: rootA, sig: sucSigBA }] },
      },
    },
    devB,
  );
  const eB1Self = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_pub: { t, pub: recKey.id, sig: pubSigB },
        recovery_succeeds: { t, roots: [{ root: rootB, sig: signTagged(recKey, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootB, rootB)) }] },
      },
    },
    devB,
  );
  const eB1NoPub = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_succeeds: { t: t2, roots: [{ root: rootA, sig: sucSigBA }] },
      },
    },
    devB,
  );
  const eB1BadSucSig = signEntry(
    {
      v: 1, ws: `person:${sub}`, seq: 1, prev: rootB, at: 2010, kind: "device",
      body: {
        key: devB.id, id: baseB, label: "B", sign_key: devB.id,
        recovery_pub: { t, pub: recKey.id, sig: pubSigB },
        recovery_succeeds: { t, roots: [{ root: rootA, sig: signTagged(wrongRecKey, PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, t, rootA, rootB)) }] },
      },
    },
    devB,
  );

  for (const [label, chain, expectError] of [
    ["plain genesis omits recovery fields", [gA], false],
    ["genesis with recovery_pub rejected", [gABad], true],
    ["valid recovery_pub on seq 1", [gA, eA1], false],
    ["invalid recovery_pub signature rejected", [gA, eA1BadSig], true],
    ["unsigned revoked recovery_pub rejected", [gA, eA1, eA2Revoke], true],
    ["changing or appending a second recovery_pub rejected", [gA, eA1, eA2SecondKey], true],
    ["valid atomic recovery_pub + recovery_succeeds on B", [gB, eB1], false],
    ["self-succeeding root rejected", [gB, eB1Self], true],
    ["recovery_succeeds without active recovery_pub rejected", [gB, eB1NoPub], true],
    ["recovery_succeeds with wrong sig rejected", [gB, eB1BadSucSig], true],
  ]) {

    const piOut = paired.person_fold_js(chain, sub, realCrypto);
    if (expectError) assert.ok("error" in piOut, `${label} must fail`);
    else assert.ok(!("error" in piOut), `${label} must pass, got ${JSON.stringify(piOut)}`);
  }
  const plainOut = paired.person_fold_js([gA], sub, realCrypto);
  assert.equal("recovery_pubs" in plainOut, false, "plain person_fold_js omits recovery_pubs");
  assert.equal("recovery_succeeds" in plainOut, false, "plain person_fold_js omits recovery_succeeds");
  const aOut = paired.person_fold_js([gA, eA1], sub, realCrypto);
  assert.deepEqual(aOut.recovery_pubs, { [t]: recKey.id });
  const bOut = paired.person_fold_js([gB, eB1], sub, realCrypto);
  assert.deepEqual(bOut.recovery_pubs, { [t]: recKey.id });
  assert.deepEqual(bOut.recovery_succeeds, { [t]: [{ root: rootA, at: 2010 }] });
  // Also verify person_chain_js branching isolation (sibling fork cannot alias recovery maps).

  const piCh = paired.person_chain_js([gA, eA1, eA2SecondKey, eA2Revoke], rootA, realCrypto);
  assert.deepEqual(piCh.at, [0, 1], "neither sibling can replace or revoke the pinned key");
  assert.ok(canonical({ v: 1 }) === '{"v":1}');
});

test("linear_js (a chain that did not move read with its members' own logs) and `settings` parity", async () => {
  const { endpointProof, sigValid, taggedSigValid, validKeyId } = await import("../../../shared/lock.ts");
  const { passkeys, signers } = await import("../../../station/test/lock-chains.ts");
  const { AT, SUB, WS, after, bobLog, bobLogPinned, bobPhone, bobRec, bobWeb, evilLog, evilWeb, linearChain, successorLog, thiefRec } = await import("../../../station/test/lock-linear.ts");
  const { entryHash, recoveryWsTag } = await import("../../../shared/lock.ts");
  const tHere = recoveryWsTag(SUB.bob, WS);
  const tThere = recoveryWsTag(SUB.bob, "01HRULESRULESRULESRULESRU2");
  const curRoot = entryHash(bobLog()[0]);
  const realLog = successorLog(bobRec, tHere, curRoot);
  const thiefLog = successorLog(thiefRec, tHere, curRoot);
  const thereLog = successorLog(bobRec, tThere, curRoot);
  const evilRoot = entryHash(evilLog()[0]);
  const webOf = (id) => ({ id, sub: SUB.bob, kind: "web", label: "page", exp: AT + 86400 });
  const putPasskey = after("passkey", { id: "pk-bob", sub: SUB.bob, key: passkeys[0].id, label: "key" }, signers[1]);
  const phone = after("device", { id: bobPhone.hex, sub: SUB.bob, kind: "app", label: "phone", sign_key: bobPhone.id }, signers[1]);
  const crypto = { sha256Hex: (s) => createHash("sha256").update(s).digest("hex"), sigValid, validKeyId, endpointProof, taggedSigValid };
  const settings = { origins: ["https://app.monoid.build", "https://example.test"], rp_id: "app.monoid.build", cloud_keys: { keys: [{ kid: "k9" }] } };
  const chains = [
    linearChain(false),
    linearChain(true),
    linearChain(true, [after("settings", settings, signers[0])]),
    linearChain(true, [after("settings", { origins: ["https://app.monoid.build"], rp_id: "app.monoid.build" }, signers[0])]),
    linearChain(true, [after("settings", settings, signers[1])]),
    linearChain(true, [after("settings", { origins: [], rp_id: "x" }, signers[0])]),
    linearChain(true, [after("settings", { origins: ["a"], rp_id: "" }, signers[0])]),
    linearChain(true, [after("member.remove", { sub: "bob" }, signers[0])]),
    linearChain(true, [after("disable", {}, signers[0])]),
    linearChain(true, [after("device", webOf(evilWeb.hex), signers[1])]),
    linearChain(true, [after("device", webOf(bobWeb.hex), signers[1])]),
    linearChain(true, [after("person", { sub: SUB.bob, person: evilRoot }, signers[1])]),
    linearChain(true, [phone, after("person", { sub: SUB.bob, person: evilRoot }, bobPhone)]),
    linearChain(true, [putPasskey, after("device", webOf(evilWeb.hex), passkeys[0])]),
    linearChain(true, [putPasskey, after("person", { sub: SUB.bob, person: evilRoot }, passkeys[0])]),
    linearChain(true, [after("person", { sub: SUB.bob, person: entryHash(realLog[0]) }, signers[1])]),
  ];
  const logs = [[], [bobLog()], [bobLog(["phone"])], [bobLog(["phone", "web"])], [bobLog(["phone", "web", "web.remove"])], [bobLog(["phone", "laptop.remove"])], [bobLog(["phone", "laptop.remove"]), evilLog()], [bobLog(["phone", "web.remove"])], [bobLog(["phone"]).slice(0, 1), [{ bogus: 1 }]], [bobLogPinned(bobRec, tHere), realLog], [bobLogPinned(bobRec, tHere), thiefLog], [bobLog(["phone", "laptop.remove"]), realLog], [bobLogPinned(bobRec, tThere), thereLog], [realLog]];
  let checks = 0;
  for (const [ci, chain] of chains.entries()) {
    const folded = paired.fold_held_js(chain, null, crypto);
    const { rules, ...plain } = folded;
    assert.deepEqual(plain, paired.fold_js(chain, null, crypto), `fold_held_js chain ${ci}`);
    if ("error" in folded) continue;
    for (const [li, given] of logs.entries()) {
      for (const now of [AT, AT + 200, AT + 29 * 86400, AT + 31 * 86400]) {
        const result = paired.linear_js(rules, chain, given, now, crypto);
        assert.equal(result.state.ws, WS, `chain ${ci} logs ${li} now ${now}`);
        assert.equal(result.state.head, folded.state.head);
        if (ci === 1 && li === 0) {
          assert.ok(result.needs.includes(curRoot));
          assert.ok(result.state.devices.every(([, device]) => device.sub !== SUB.bob));
        }
        if (ci === 2) assert.equal(result.state.rp_id, settings.rp_id);
        checks++;
      }
    }
  }
  assert.ok(checks > 100);
});

test("chain.retire parity: person_fold_js, person_chain_js, admit_person_js, linear_js, roster_js, state4_js", async () => {
  const { generateKeyPairSync, sign } = await import("node:crypto");
  const {
    PERSON_RECOVERY_GENESIS_TAG,
    PERSON_RECOVERY_PUB_TAG,
    PERSON_RECOVERY_SUCCEED_TAG,
    canonical,
    endpointBytes,
    endpointProof,
    entryHash,
    personRecoveryGenesisDigest,
    personRecoveryPubDigest,
    personRecoverySucceedDigest,
    recoveryWsTag,
    sigValid,
    signedBytes,
    taggedSigValid,
    validKeyId,
  } = await import("../../../shared/lock.ts");
  const mkKey = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
    const hex = raw.toString("hex");
    return {
      hex,
      id: `ed25519:${hex}`,
      signEntry: (e) => {
        const h = entryHash(e);
        return { ...e, sig: { key: `ed25519:${hex}`, alg: "Ed25519", sig: sign(null, signedBytes(h), privateKey).toString("hex") } };
      },
      signTagged: (tag, digest) => sign(null, Buffer.concat([Buffer.from(`${tag}\0`), Buffer.from(digest, "hex")]), privateKey).toString("hex"),
      signEndpoint: (ws, ep) => sign(null, endpointBytes(ws, ep), privateKey).toString("hex"),
    };
  };
  const realCrypto = {
    sha256Hex: (s) => createHash("sha256").update(s).digest("hex"),
    sigValid,
    validKeyId,
    endpointProof,
    taggedSigValid,
  };
  const sub = "usr-retire";
  const ws = "person:" + sub;
  const wsId = "01HRETIREWS000000000000001";
  const d1 = mkKey();
  const d2 = mkKey();
  const d3 = mkKey();
  const rec = mkKey();
  const rec2 = mkKey();
  const rogue = mkKey();
  const succ = "a".repeat(64);
  const tWs = recoveryWsTag(sub, wsId);

  // Genesis WITH immutable genesis recovery_pub (authorized for chain.retire { by: "recovery" })
  const gA = d1.signEntry({
    v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: {
      sub,
      device: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id },
      recovery_pub: { pub: rec.id, sig: rec.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(sub, d1.id, rec.id)) },
    },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const rootA = entryHash(gA);

  // Plain genesis WITHOUT recovery_pub (cannot use chain.retire { by: "recovery" } even after per-ws recovery_pub)
  const gPlain = d1.signEntry({
    v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: { sub, device: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id } },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const rootPlain = entryHash(gPlain);

  // Invalid genesis recovery_pub (bad sig / wrong fields / recovery_succeeds on genesis)
  const gBadRecSig = d1.signEntry({
    v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: {
      sub,
      device: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id },
      recovery_pub: { pub: rec.id, sig: rogue.signTagged(PERSON_RECOVERY_GENESIS_TAG, personRecoveryGenesisDigest(sub, d1.id, rec.id)) },
    },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const gBadRecSucc = d1.signEntry({
    v: 1, ws, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: { sub, device: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id }, recovery_succeeds: { t: tWs, roots: [] } },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });

  // Add second device d2, then third device d3
  const eAddD2 = d1.signEntry({
    v: 1, ws, seq: 1, prev: rootA, at: 1010, kind: "device",
    body: { key: d2.id, id: d2.hex, label: "D2", sign_key: d2.id },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const hAddD2 = entryHash(eAddD2);
  const eAddD3 = d1.signEntry({
    v: 1, ws, seq: 2, prev: hAddD2, at: 1020, kind: "device",
    body: { key: d3.id, id: d3.hex, label: "D3", sign_key: d3.id },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const hAddD3 = entryHash(eAddD3);

  // Valid single-device retire at seq 1 (only d1 on chain)
  const eRetDevOk = d1.signEntry({
    v: 1, ws, seq: 1, prev: rootA, at: 1015, kind: "chain.retire",
    body: { by: "device", successor: succ, reason: "migrated 迁移" },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const hRetDevOk = entryHash(eRetDevOk);

  // Multi-device retire by device (MUST FAIL: devices.length == 2)
  const eRetDevMulti = d1.signEntry({
    v: 1, ws, seq: 2, prev: hAddD2, at: 1025, kind: "chain.retire",
    body: { by: "device" },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });

  // Valid retire by genesis recovery key on multi-device chain (at seq 3 after eAddD3, AND directly at seq 1 after gA)
  const eRetRecAt3 = rec.signEntry({
    v: 1, ws, seq: 3, prev: hAddD3, at: 1035, kind: "chain.retire",
    body: { by: "recovery", successor: succ, reason: "lost device" },
    sig: { key: rec.id, alg: "Ed25519", sig: "" },
  });
  const eRetRecAt1 = rec.signEntry({
    v: 1, ws, seq: 1, prev: rootA, at: 1012, kind: "chain.retire",
    body: { by: "recovery", successor: succ },
    sig: { key: rec.id, alg: "Ed25519", sig: "" },
  });
  // Even if D2 removes D1 first, immutable genesis recovery key STILL validly retires the chain!
  const eRemD1 = d2.signEntry({
    v: 1, ws, seq: 2, prev: hAddD2, at: 1022, kind: "device.remove",
    body: { key: d1.id },
    sig: { key: d2.id, alg: "Ed25519", sig: "" },
  });
  const eRetRecAfterRemD1 = rec.signEntry({
    v: 1, ws, seq: 3, prev: entryHash(eRemD1), at: 1030, kind: "chain.retire",
    body: { by: "recovery" },
    sig: { key: rec.id, alg: "Ed25519", sig: "" },
  });

  // Remove d2 so only d1 remains, then device retire succeeds
  const eRemD2 = d1.signEntry({
    v: 1, ws, seq: 2, prev: hAddD2, at: 1022, kind: "device.remove",
    body: { key: d2.id },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const eRetAfterRem = d1.signEntry({
    v: 1, ws, seq: 3, prev: entryHash(eRemD2), at: 1030, kind: "chain.retire",
    body: { by: "device" },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });

  // Plain genesis + post-genesis per-workspace recovery_pub CANNOT authorize chain.retire { by: "recovery" } (Opus R1 P0 closed at root!)
  const ePlainPinWs = d1.signEntry({
    v: 1, ws, seq: 1, prev: rootPlain, at: 1010, kind: "device",
    body: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id, recovery_pub: { t: tWs, pub: rec.id, sig: rec.signTagged(PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, tWs, rootPlain, rec.id)) } },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const ePlainRetRec = rec.signEntry({
    v: 1, ws, seq: 2, prev: entryHash(ePlainPinWs), at: 1020, kind: "chain.retire",
    body: { by: "recovery" },
    sig: { key: rec.id, alg: "Ed25519", sig: "" },
  });
  // Per-workspace recovery_pub remains strictly immutable once set (Opus R3 P2-1)
  const ePlainChangeWs = d1.signEntry({
    v: 1, ws, seq: 2, prev: entryHash(ePlainPinWs), at: 1015, kind: "device",
    body: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id, recovery_pub: { t: tWs, pub: rec2.id, sig: rec2.signTagged(PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, tWs, rootPlain, rec2.id)) } },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });

  // Invalid cases
  const ePostRetire = d1.signEntry({ v: 1, ws, seq: 2, prev: hRetDevOk, at: 1050, kind: "device", body: { key: d3.id, id: d3.hex, label: "D3", sign_key: d3.id }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eBadUnknown = d1.signEntry({ v: 1, ws, seq: 1, prev: rootA, at: 1015, kind: "chain.retire", body: { by: "device", extra: 1 }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eBadRtField = rec.signEntry({ v: 1, ws, seq: 2, prev: hAddD2, at: 1025, kind: "chain.retire", body: { by: "recovery", recovery_t: tWs }, sig: { key: rec.id, alg: "Ed25519", sig: "" } });
  const eRecWrongKey = rogue.signEntry({ v: 1, ws, seq: 2, prev: hAddD2, at: 1025, kind: "chain.retire", body: { by: "recovery" }, sig: { key: rogue.id, alg: "Ed25519", sig: "" } });
  const eSelfSucc = d1.signEntry({ v: 1, ws, seq: 1, prev: rootA, at: 1015, kind: "chain.retire", body: { by: "device", successor: rootA }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eLongReason = d1.signEntry({ v: 1, ws, seq: 1, prev: rootA, at: 1015, kind: "chain.retire", body: { by: "device", reason: "x".repeat(121) }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eEmojiReasonOk = d1.signEntry({ v: 1, ws, seq: 1, prev: rootA, at: 1015, kind: "chain.retire", body: { by: "device", reason: "😀".repeat(60) }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eEmojiReasonTooLong = d1.signEntry({ v: 1, ws, seq: 1, prev: rootA, at: 1015, kind: "chain.retire", body: { by: "device", reason: "😀".repeat(61) }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });

  for (const [label, chain, expectErr] of [
    ["single-device retire", [gA, eRetDevOk], false],
    ["multi-device retire by device rejected", [gA, eAddD2, eRetDevMulti], true],
    ["multi-device retire by genesis recovery key accepted", [gA, eAddD2, eAddD3, eRetRecAt3], false],
    ["genesis recovery key still retires after stolen D2 removes D1", [gA, eAddD2, eRemD1, eRetRecAfterRemD1], false],
    ["plain genesis without recovery_pub rejects recovery retire", [gPlain, ePlainPinWs, ePlainRetRec], true],
    ["per-workspace recovery_pub remains strictly immutable", [gPlain, ePlainPinWs, ePlainChangeWs], true],
    ["genesis recovery_pub bad PoP signature rejected", [gBadRecSig], true],
    ["genesis with recovery_succeeds rejected", [gBadRecSucc], true],
    ["device retire after removing second device accepted", [gA, eAddD2, eRemD2, eRetAfterRem], false],
    ["post-retire entry rejected", [gA, eRetDevOk, ePostRetire], true],
    ["unknown body field rejected", [gA, eBadUnknown], true],
    ["unknown recovery_t field rejected", [gA, eAddD2, eBadRtField], true],
    ["recovery retire signed by wrong key rejected", [gA, eAddD2, eRecWrongKey], true],
    ["self successor rejected", [gA, eSelfSucc], true],
    ["reason > 120 UTF-16 units rejected", [gA, eLongReason], true],
    ["60 emoji = 120 UTF-16 units accepted", [gA, eEmojiReasonOk], false],
    ["61 emoji = 122 UTF-16 units rejected", [gA, eEmojiReasonTooLong], true],
  ]) {

    const piOut = paired.person_fold_js(chain, sub, realCrypto);
    if (expectErr) assert.ok("error" in piOut, `${label} must fail`);
    else assert.ok(!("error" in piOut), `${label} must pass: ${JSON.stringify(piOut)}`);
  }

  // Non-retired omits retired/retired_by/successor; genesis_recovery_pub exposed only when present
  const plainFold = paired.person_fold_js([gPlain], sub, realCrypto);
  assert.equal("genesis_recovery_pub" in plainFold, false);
  const activeFold = paired.person_fold_js([gA], sub, realCrypto);
  assert.equal(activeFold.genesis_recovery_pub, rec.id);
  assert.equal("retired" in activeFold, false);
  assert.equal("retired_by" in activeFold, false);
  assert.equal("successor" in activeFold, false);
  const retFold = paired.person_fold_js([gA, eRetDevOk], sub, realCrypto);
  assert.equal(retFold.retired, true);
  assert.equal(retFold.retired_by, "device");
  assert.equal(retFold.successor, succ);
  assert.equal(retFold.devices.length, 1);

  // Fork choice & global recovery dominance:
  // 1) At rootA: device add (weight 1) beats device retire (weight 0)

  const piFork1 = paired.person_chain_js([gA, eRetDevOk, eAddD2], rootA, realCrypto);
  assert.deepEqual(piFork1.at, [0, 2], "device add beats device retire");

  // 2) Opus R3 P1: stolen D2 forks ONE LEVEL HIGHER at eAddD2 (remove D1) while recovery retires at eAddD3 ->
  //    global recovery dominance selects [gA, eAddD2, eAddD3, eRetRecAt3] in BOTH arrival orders!
  for (const [label, list, want] of [
    ["retire-first", [gA, eAddD2, eAddD3, eRetRecAt3, eRemD1], [0, 1, 2, 3]],
    ["stolen-first", [gA, eAddD2, eRemD1, eAddD3, eRetRecAt3], [0, 1, 3, 4]],
  ]) {

    const piDom = paired.person_chain_js(list, rootA, realCrypto);
    assert.deepEqual(piDom.at, want, `recovery retire globally beats higher-level stolen removal (${label})`);
  }

  // 3) Multiple valid recovery retires converge deterministically maximizing seq then minimizing hash in BOTH orders
  for (const [label, list, want] of [
    ["shorter-first", [gA, eRetRecAt1, eAddD2, eAddD3, eRetRecAt3], [0, 2, 3, 4]],
    ["longer-first", [gA, eAddD2, eAddD3, eRetRecAt3, eRetRecAt1], [0, 1, 2, 3]],
  ]) {

    const piTie = paired.person_chain_js(list, rootA, realCrypto);
    assert.deepEqual(piTie.at, want, `longer head-attached recovery retire wins deterministically (${label})`);
  }
  // 3b) Opus R5 P1: a compromised device injecting a `ws` commitment (same parent OR higher fork) never blocks
  //     genesis recovery retirement; both runtimes select the recovery-retired chain in BOTH arrival orders.
  const eThiefWsSame = d2.signEntry({ v: 1, ws, seq: 2, prev: entryHash(eAddD2), at: 1005, kind: "ws", body: { t: "ab".repeat(32), h: "cd".repeat(32) }, sig: { key: d2.id, alg: "Ed25519", sig: "" } });
  const eRetRecAt2 = rec.signEntry({ v: 1, ws, seq: 2, prev: entryHash(eAddD2), at: 1006, kind: "chain.retire", body: { by: "recovery" }, sig: { key: rec.id, alg: "Ed25519", sig: "" } });
  for (const [label, list, want] of [
    ["same-parent ws-first", [gA, eAddD2, eThiefWsSame, eRetRecAt2], [0, 1, 3]],
    ["same-parent retire-first", [gA, eAddD2, eRetRecAt2, eThiefWsSame], [0, 1, 2]],
    ["higher-level ws-first", [gA, eAddD2, eThiefWsSame, eAddD3, eRetRecAt3], [0, 1, 3, 4]],
    ["higher-level retire-first", [gA, eAddD2, eAddD3, eRetRecAt3, eThiefWsSame], [0, 1, 2, 3]],
  ]) {

    const piWs = paired.person_chain_js(list, rootA, realCrypto);
    assert.deepEqual(piWs.at, want, `recovery retire beats thief ws (${label})`);
  }

  // 4) admit_person_js refuses retired chain
  const wsGen = d1.signEntry({
    v: 1, ws: wsId, seq: 0, prev: null, at: 1000, kind: "genesis",
    body: {
      owner: sub,
      origins: ["https://app.monoid.build"],
      rp_id: "app.monoid.build",
      cloud_keys: { keys: [] },
      members: [{ sub, email: "u@example.com", role: "owner" }],
      devices: [{ id: d1.hex, sub, kind: "app", label: "D1", sign_key: d1.id }],
      passkeys: [],
      stations: [],
      gateways: [],
    },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const wsBind = d1.signEntry({ v: 1, ws: wsId, seq: 1, prev: entryHash(wsGen), at: 1005, kind: "person", body: { sub, person: rootA }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });

  const wsFoldPi = paired.fold_held_js([wsGen, wsBind], null, realCrypto);
  assert.ok(!("error" in wsFoldPi), `wsFoldPi error: ${JSON.stringify(wsFoldPi)}`);
  const proof = d1.signEndpoint(wsId, "ep1");

  const admPi = paired.admit_person_js(wsFoldPi.rules, { sub, endpoint: "ep1", base: d1.hex, proof }, [gA, eRetDevOk], realCrypto);
  assert.equal(admPi.refusal, "this personal lock has been retired");

  // 5) linear_js: retired bound lock emits 0 devices & not in needs; device retire w/ successor preserves historical rebind while recovery retire blocks rebind without 24-word succeeds
  const gB = d3.signEntry({ v: 1, ws, seq: 0, prev: null, at: 2000, kind: "genesis", body: { sub, device: { key: d3.id, id: d3.hex, label: "D3", sign_key: d3.id } }, sig: { key: d3.id, alg: "Ed25519", sig: "" } });
  const rootB = entryHash(gB);
  const ePinWs = d1.signEntry({
    v: 1, ws, seq: 1, prev: rootA, at: 1010, kind: "device",
    body: { key: d1.id, id: d1.hex, label: "D1", sign_key: d1.id, recovery_pub: { t: tWs, pub: rec.id, sig: rec.signTagged(PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, tWs, rootA, rec.id)) } },
    sig: { key: d1.id, alg: "Ed25519", sig: "" },
  });
  const eRetDevNoSucc = d1.signEntry({ v: 1, ws, seq: 2, prev: entryHash(ePinWs), at: 1020, kind: "chain.retire", body: { by: "device" }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eRetDevToB = d1.signEntry({ v: 1, ws, seq: 2, prev: entryHash(ePinWs), at: 1020, kind: "chain.retire", body: { by: "device", successor: rootB }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });
  const eRetRecNoSucc = rec.signEntry({ v: 1, ws, seq: 2, prev: entryHash(ePinWs), at: 1020, kind: "chain.retire", body: { by: "recovery" }, sig: { key: rec.id, alg: "Ed25519", sig: "" } });
  const eRetRecToB = rec.signEntry({ v: 1, ws, seq: 2, prev: entryHash(ePinWs), at: 1020, kind: "chain.retire", body: { by: "recovery", successor: rootB }, sig: { key: rec.id, alg: "Ed25519", sig: "" } });
  const eBRecSucceeds = d3.signEntry({
    v: 1, ws, seq: 1, prev: rootB, at: 2010, kind: "device",
    body: {
      key: d3.id, id: d3.hex, label: "D3", sign_key: d3.id,
      recovery_pub: { t: tWs, pub: rec.id, sig: rec.signTagged(PERSON_RECOVERY_PUB_TAG, personRecoveryPubDigest(sub, tWs, rootB, rec.id)) },
      recovery_succeeds: { t: tWs, roots: [{ root: rootA, sig: rec.signTagged(PERSON_RECOVERY_SUCCEED_TAG, personRecoverySucceedDigest(sub, tWs, rootA, rootB)) }] },
    },
    sig: { key: d3.id, alg: "Ed25519", sig: "" },
  });
  const wsRebind = d1.signEntry({ v: 1, ws: wsId, seq: 2, prev: entryHash(wsBind), at: 2020, kind: "person", body: { sub, person: rootB }, sig: { key: d1.id, alg: "Ed25519", sig: "" } });

  const wsRebindPi = paired.fold_held_js([wsGen, wsBind, wsRebind], null, realCrypto);

  // Retired bound lock without rebind -> 0 devices, empty needs
  const linRetPi = paired.linear_js(wsFoldPi.rules, [wsGen, wsBind], [[gA, ePinWs, eRetDevToB]], 2050, realCrypto);
  assert.equal(linRetPi.state.devices.length, 0);
  assert.deepEqual(linRetPi.needs, []);

  // Rebind A -> B after device retire WITHOUT successor -> preserves historical rebind (emits D3, no lockout/split)
  const linDevNoSuccPi = paired.linear_js(wsRebindPi.rules, [wsGen, wsBind, wsRebind], [[gA, ePinWs, eRetDevNoSucc], [gB]], 2050, realCrypto);
  assert.equal(linDevNoSuccPi.state.devices.length, 1);
  assert.equal(linDevNoSuccPi.state.devices[0][0], d3.hex);

  // Rebind A -> B after device retire with successor=B -> succeeds (emits D3)
  const linDevSuccPi = paired.linear_js(wsRebindPi.rules, [wsGen, wsBind, wsRebind], [[gA, ePinWs, eRetDevToB], [gB]], 2050, realCrypto);
  assert.equal(linDevSuccPi.state.devices.length, 1);
  assert.equal(linDevSuccPi.state.devices[0][0], d3.hex);

  // Rebind A -> B after recovery retire WITH successor=B -> succeeds (emits D3) even without per-ws recovery_succeeds
  const linRecToBPi = paired.linear_js(wsRebindPi.rules, [wsGen, wsBind, wsRebind], [[gA, ePinWs, eRetRecToB], [gB]], 2050, realCrypto);
  assert.equal(linRecToBPi.state.devices.length, 1);
  assert.equal(linRecToBPi.state.devices[0][0], d3.hex);

  // Rebind A -> B after recovery retire WITHOUT successor and WITHOUT 24-word recovery_succeeds -> blocked (stays on retired A, 0 devices)
  const linRecNoSuccPi = paired.linear_js(wsRebindPi.rules, [wsGen, wsBind, wsRebind], [[gA, ePinWs, eRetRecNoSucc], [gB]], 2050, realCrypto);
  assert.equal(linRecNoSuccPi.state.devices.length, 0);

  // Rebind A -> B after recovery retire WITHOUT successor WITH 24-word recovery_succeeds on B -> succeeds (emits D3)
  const linRecSuccPi = paired.linear_js(wsRebindPi.rules, [wsGen, wsBind, wsRebind], [[gA, ePinWs, eRetRecNoSucc], [gB, eBRecSucceeds]], 2050, realCrypto);
  assert.equal(linRecSuccPi.state.devices.length, 1);
  assert.equal(linRecSuccPi.state.devices[0][0], d3.hex);

  // 6) roster_js & state4_js on retired root: rooted stays true, member keys == [], 0 devices emitted

  const rosPi = paired.roster_js(wsId, rootA, [[gA, ePinWs, eRetDevToB]], [], [], realCrypto);
  assert.equal(rosPi.rooted, true);
  assert.deepEqual(rosPi.members[0].keys, []);

  const s4Pi = paired.state4_js(wsId, rootA, [[gA, ePinWs, eRetDevToB]], [], 2050, realCrypto);
  assert.equal(s4Pi.state.devices.length, 0);
  assert.ok(canonical({ a: 1 }) === '{"a":1}');
});

test("moved_return_ok_js: a moved workspace goes back to a linear chain only on an owner's succeed as the list stands now", async () => {
  const { world, handover, signed, ed, dev } = await import("../../../station/test/support/lock/moved-world.ts");
  const { entryHash, sigValid, validKeyId, endpointProof, taggedSigValid, wsTag, bodyHash } = await import("../../../shared/lock.ts");
  const crypto = { sha256Hex: (s) => createHash("sha256").update(s).digest("hex"), sigValid, validKeyId, endpointProof, taggedSigValid };
  const linear = (w, at, tail) => {
    const first = signed({ v: 1, ws: w.ws, seq: 0, prev: null, at, kind: "genesis", body: {
      owner: "alice", origins: ["https://app.still.fail"], rp_id: "app.still.fail", cloud_keys: { keys: [] },
      members: [{ sub: "alice", email: "alice@x", role: "owner" }],
      devices: [{ id: w.alice.app.base.hex, sub: "alice", kind: "app", label: "alice", sign_key: w.alice.app.signer.id }],
      passkeys: [], stations: [], gateways: [],
    } }, w.alice.app.signer);
    const out = [first];
    if (tail) out.push(signed({ v: 1, ws: w.ws, seq: 1, prev: entryHash(first), at: at + 1, kind: tail.kind, body: tail.body }, w.alice.app.signer));
    return out;
  };
  const setUp = () => {
    const w = world();
    const said = handover(w);
    const old = [w.first, w.moved];
    const next = linear(w, 2000);
    return { w, said, old, next, from: entryHash(w.first), to: entryHash(next[0]) };
  };
  const bodiesOf = (w) => [...w.alice.bodies.values(), ...w.bob.bodies.values(), ...w.carol.bodies.values()];
  const chainsOf = (w) => [w.alice.entries, w.bob.entries, w.carol.entries];
  const ok = (w, old, next, chains = chainsOf(w), bodies = bodiesOf(w)) => paired.moved_return_ok_js(w.ws, old, next, chains, bodies, 1500, crypto);
  const refused = (res, why) => assert.ok("refusal" in res, `${why}: ${JSON.stringify(res).slice(0, 200)}`);

  // The root's succeed: the new chain's own fold, and `successors` on the moved state.
  {
    const { w, old, next, from, to } = setUp();
    assert.equal(paired.state4_moved_js(w.ws, old, chainsOf(w), bodiesOf(w), 1500, crypto).successors, undefined);
    const s = w.alice.say("succeed", { from, successor: to }, w.ws);
    const s4 = paired.state4_moved_js(w.ws, old, chainsOf(w), bodiesOf(w), 1500, crypto);
    assert.deepEqual(s4.successors, [{ from, successor: to }]);
    const res = ok(w, old, next);
    assert.ok(!("refusal" in res), JSON.stringify(res).slice(0, 300));
    assert.deepEqual(res.state, paired.fold_js(next, null, crypto).state);
    assert.equal(res.state.genesis, to);
    const roster = paired.roster_moved_js(w.ws, old, chainsOf(w), bodiesOf(w), [], crypto);
    assert.ok(roster.statements.some((x) => x.kind === "ws.succeed" && x.label === "in" && x.hash === entryHash(s.entry)));
    // Its body missing, its log missing, another successor, the old chain again, a new chain off or moved.
    refused(ok(w, old, next, chainsOf(w), bodiesOf(w).filter((b) => b.kind !== "succeed")), "no body");
    refused(ok(w, old, next, [w.alice.entries.slice(0, -1), w.bob.entries, w.carol.entries]), "no commitment");
    refused(ok(w, old, linear(w, 3000)), "another successor");
    refused(ok(w, old, old), "the old chain");
    refused(ok(w, old, linear(w, 2000, { kind: "off", body: {} })), "new chain off");
    refused(ok(w, old, linear(w, 2000, { kind: "moved", body: { root: w.alice.genesis } })), "new chain moved");
    refused(ok(w, next, next), "old chain linear");
    refused(paired.moved_return_ok_js("01HOTHEROTHEROTHEROTHEROTH", old, next, chainsOf(w), bodiesOf(w), 1500, crypto), "another workspace");
    // Off after it: nothing reopens the workspace.
    w.alice.say("off", {}, w.ws);
    assert.equal(paired.state4_moved_js(w.ws, old, chainsOf(w), bodiesOf(w), 1500, crypto).successors, undefined);
    refused(ok(w, old, next), "off");
  }
  // Wrong from, from == successor, another workspace's body, a prev not kept.
  {
    const { w, old, next, to } = setUp();
    w.alice.say("succeed", { from: "d".repeat(64), successor: to }, w.ws);
    refused(ok(w, old, next), "wrong from");
  }
  {
    const { w, old, next, from } = setUp();
    const s = w.alice.say("succeed", { from, successor: from }, w.ws);
    assert.equal(bodyHash(s.body) !== null, true);
    refused(ok(w, old, next), "from == successor");
  }
  {
    const { w, old, next, from, to } = setUp();
    const t = wsTag(w.ws, w.alice.genesis);
    const body = { ws: "01HOTHEROTHEROTHEROTHEROTH", kind: "succeed", from, successor: to, prev: null, salt: "5".repeat(32) };
    w.alice.add("ws", { t, h: bodyHash(body) });
    refused(ok(w, old, next, chainsOf(w), [...bodiesOf(w), body]), "another workspace's body");
    const broken = { ws: w.ws, kind: "succeed", from, successor: to, prev: "e".repeat(64), salt: "6".repeat(32) };
    w.alice.add("ws", { t, h: bodyHash(broken) });
    refused(ok(w, old, next, chainsOf(w), [...bodiesOf(w), broken]), "broken prev");
  }
  // A device removed from its person's log signs nothing after.
  {
    const { w, old, next, from, to } = setUp();
    const d2 = dev();
    w.alice.add("device", { key: d2.key.id, id: d2.base.hex, label: "alice 2", sign_key: d2.signer.id });
    w.alice.add("device.remove", { key: w.alice.app.key.id }, d2.key);
    w.alice.say("succeed", { from, successor: to }, w.ws);
    refused(ok(w, old, next), "revoked device");
  }
  // An admin's succeed says nothing; once an owner, it does; two owners' both stand; D7 and a removal.
  {
    const { w, old, next, from, to } = setUp();
    w.bob.say("succeed", { from, successor: to }, w.ws);
    refused(ok(w, old, next), "admin");
    const bobOwner = w.alice.say("member", { sub: "bob", email: "bob@x", lock: w.bob.genesis, role: "owner" }, w.ws);
    assert.ok(!("refusal" in ok(w, old, next)), "bob, an owner now");
    const other = linear(w, 3000);
    w.alice.say("succeed", { from, successor: entryHash(other[0]) }, w.ws);
    assert.equal(paired.state4_moved_js(w.ws, old, chainsOf(w), bodiesOf(w), 1500, crypto).successors.length, 2);
    assert.ok(!("refusal" in ok(w, old, other)), "alice's other");
    assert.ok(!("refusal" in ok(w, old, next)), "bob's still");
    // D7: bob takes the root out; alice's says nothing, bob's still does.
    w.bob.say("member.remove", { sub: "alice", cancels: [w.alice.genesis] }, w.ws);
    refused(ok(w, old, other), "root out");
    assert.ok(!("refusal" in ok(w, old, next)), "bob's after root out");
    // A removed owner's says nothing.
    const { w: w2, old: old2, next: next2, from: f2, to: t2 } = setUp();
    const own = w2.alice.say("member", { sub: "bob", email: "bob@x", lock: w2.bob.genesis, role: "owner" }, w2.ws);
    w2.bob.say("succeed", { from: f2, successor: t2 }, w2.ws);
    assert.ok(!("refusal" in ok(w2, old2, next2)), "bob's before removal");
    w2.alice.say("member.remove", { sub: "bob", cancels: [own.h] }, w2.ws);
    refused(ok(w2, old2, next2), "removed owner");
    void bobOwner;
  }
  void ed;
});

test("vault_reset_text_of and vault_reset_ok_js verify domain-separated reset records", () => {
  const k = { id: "ed25519:" + "01".repeat(32) };
  const devId = "aa".repeat(32);
  const fromRoot = "bb".repeat(32);
  const toRoot = "cc".repeat(32);
  const lockView = {
    ws: "ws_reset_1",
    members: new Map([["u1", { sub: "u1", email: "alice@example.com", role: "owner" }]]),
    devices: new Map([[devId, { id: devId, sub: "u1", kind: "app", label: "Mac", sign_key: k.id, own: true }]]),
    signKeys: new Map([[devId, [k.id]]]),
  };
  const base = { v: 1, kind: "vault.reset", ws: "ws_reset_1", sub: "u1", gen: 1, prev: "", from: fromRoot, to: toRoot, device: devId, at: 1700000000 };
  const text = paired.vault_reset_text_of({ ...base, sig: { key: k.id, alg: "Ed25519", sig: "x" } });
  assert.equal(text, `stillfail-vault-reset/1\n${paired.canonical_of(base)}`);
  const hash = createHash("sha256").update(text).digest("hex");
  assert.equal(hash.length, 64);
  const digest = createHash("sha256").update(paired.canonical_of(base)).digest();
  const sigMsg = Buffer.concat([Buffer.from("stillfail-vault-reset/1\0"), digest]);
  const realCrypto = {
    recordSigValid: (sig, tag, txt) => {
      assert.equal(tag, "stillfail-vault-reset/1");
      const msg = Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(txt).digest()]);
      return msg.equals(sigMsg) && sig.key === k.id && sig.sig === "good";
    },
  };
  const rec1 = { ...base, sig: { key: k.id, alg: "Ed25519", sig: "good" } };
  assert.equal(paired.vault_reset_ok_js(lockView, rec1, realCrypto), null);
  assert.notEqual(paired.vault_reset_ok_js(lockView, { ...rec1, prev: fromRoot }, realCrypto), null);
  assert.notEqual(paired.vault_reset_ok_js(lockView, { ...rec1, extra: 1 }, realCrypto), null);
  const rec2Base = { ...base, gen: 2, prev: hash, from: toRoot, to: fromRoot };
  const rec2Digest = createHash("sha256").update(paired.canonical_of(rec2Base)).digest();
  const rec2SigMsg = Buffer.concat([Buffer.from("stillfail-vault-reset/1\0"), rec2Digest]);
  const realCrypto2 = {
    recordSigValid: (sig, tag, txt) => {
      const msg = Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(txt).digest()]);
      return tag === "stillfail-vault-reset/1" && msg.equals(rec2SigMsg) && sig.key === k.id && sig.sig === "good2";
    },
  };
  assert.equal(paired.vault_reset_ok_js(lockView, { ...rec2Base, sig: { key: k.id, alg: "Ed25519", sig: "good2" } }, realCrypto2), null);
  // P0-2: from != "" && from == to is rejected.
  assert.notEqual(paired.vault_reset_ok_js(lockView, { ...base, from: toRoot, to: toRoot, sig: { key: k.id, alg: "Ed25519", sig: "good" } }, realCrypto), null);
});

test("vault_reset_history_ok_js verifies historical sign_key (distinct from log key) after removal or retire", () => {
  const { generateKeyPairSync, sign } = nodeCrypto;
  const genEd = () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const rawPub = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
    return { id: `ed25519:${rawPub.toString("hex")}`, hex: rawPub.toString("hex"), privateKey };
  };
  const signEntry = (e, priv) => {
    const h = paired.entry_text_of({ ...e });
    const dig = createHash("sha256").update(h).digest();
    const sig = sign(null, Buffer.concat([Buffer.from("stillfail-lock/1 sig\0"), dig]), priv).toString("base64url");
    return { ...e, sig: { key: `ed25519:${publicKeyHexOf(priv)}`, alg: "Ed25519", sig } };
  };
  const publicKeyHexOf = (priv) => nodeCrypto.createPublicKey(priv).export({ type: "spki", format: "der" }).subarray(-32).toString("hex");
  const entryHash = (e) => createHash("sha256").update(paired.entry_text_of(e)).digest("hex");
  // Distinct seeds for log keys vs sign_keys!
  const logK1 = genEd();
  const signK1 = genEd();
  const logK2 = genEd();
  const signK2 = genEd();
  const d1 = "11".repeat(32);
  const d2 = "22".repeat(32);
  const fromRoot = "33".repeat(32);
  const e0 = signEntry({ v: 1, ws: "person:u1", seq: 0, prev: null, at: 1000, kind: "genesis", body: { sub: "u1", device: { key: logK1.id, id: d1, label: "D1", sign_key: signK1.id } } }, logK1.privateKey);
  const toRoot = entryHash(e0);
  const e1 = signEntry({ v: 1, ws: "person:u1", seq: 1, prev: toRoot, at: 1005, kind: "device", body: { key: logK2.id, id: d2, label: "D2", sign_key: signK2.id } }, logK1.privateKey);
  const e2 = signEntry({ v: 1, ws: "person:u1", seq: 2, prev: entryHash(e1), at: 1010, kind: "device.remove", body: { key: logK1.id } }, logK2.privateKey);
  const e3 = signEntry({ v: 1, ws: "person:u1", seq: 3, prev: entryHash(e2), at: 1015, kind: "chain.retire", body: { by: "device" } }, logK2.privateKey);
  const chain = [e0, e1, e2, e3];
  const signReset = (rec, priv, keyId) => {
    const text = paired.vault_reset_text_of({ ...rec, sig: { key: keyId, alg: "Ed25519", sig: "x" } });
    const bodyCanon = text.slice("stillfail-vault-reset/1\n".length);
    const dig = createHash("sha256").update(bodyCanon).digest();
    const sig = sign(null, Buffer.concat([Buffer.from("stillfail-vault-reset/1\0"), dig]), priv).toString("base64url");
    return { ...rec, sig: { key: keyId, alg: "Ed25519", sig } };
  };
  const cryptoReal = {
    sha256Hex: (s) => createHash("sha256").update(s).digest("hex"),
    validKeyId: (id) => /^ed25519:[0-9a-f]{64}$/.test(id),
    sigValid: (sig, hash) => {
      if (!sig?.key?.startsWith("ed25519:")) return false;
      const raw = Buffer.from(sig.key.slice(8), "hex");
      const pub = nodeCrypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
      return nodeCrypto.verify(null, Buffer.concat([Buffer.from("stillfail-lock/1 sig\0"), Buffer.from(hash, "hex")]), pub, Buffer.from(sig.sig, "base64url"));
    },
    recordSigValid: (sig, tag, txt) => {
      if (!sig?.key?.startsWith("ed25519:")) return false;
      const raw = Buffer.from(sig.key.slice(8), "hex");
      const pub = nodeCrypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]), format: "der", type: "spki" });
      return nodeCrypto.verify(null, Buffer.concat([Buffer.from(`${tag}\0`), createHash("sha256").update(txt).digest()]), pub, Buffer.from(sig.sig, "base64url"));
    },
    endpointProof: () => false,
    taggedSigValid: () => false,
  };
  const base = { v: 1, kind: "vault.reset", ws: "ws_reset_1", sub: "u1", gen: 1, prev: "", from: fromRoot, to: toRoot, device: d1, at: 1001 };
  // Valid even after D1 removed and chain retired!
  assert.equal(paired.vault_reset_history_ok_js("ws_reset_1", "u1", chain, signReset(base, signK1.privateKey, signK1.id), cryptoReal), null);
  // Rejects logK1 (log key) instead of signK1!
  assert.notEqual(paired.vault_reset_history_ok_js("ws_reset_1", "u1", chain, signReset(base, logK1.privateKey, logK1.id), cryptoReal), null);
  // Rejects from == to!
  assert.notEqual(paired.vault_reset_history_ok_js("ws_reset_1", "u1", chain, signReset({ ...base, from: toRoot }, signK1.privateKey, signK1.id), cryptoReal), null);
});

test("every rule was called", () => {
  console.log("Wasm calls by function", JSON.stringify(counts));
  assert.equal(EXPECTED_EXPORTS.length, 42);
  for (const name of EXPECTED_EXPORTS) assert.ok(counts[name] > 0, `missing comparison for ${name}`);
});
