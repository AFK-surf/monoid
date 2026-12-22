// Compare Pion lock rules and the station API with the TypeScript oracle on
// seeded random chains (each entry of a random kind, its body well formed or not, signed by a key in the lock or not,
// following the head or not), every prefix folds to the same state or is refused with the same words, and each device
// is let in or turned away the same. The cryptography is the stations' own on both sides.
import assert from "node:assert/strict";
import { createHash, createPublicKey, verify as nodeVerify } from "node:crypto";
import { after, test } from "node:test";
import { type Entry, type LockState, type Verify, admit as stationAdmit, endpointBytes, endpointProof, entryHash, fold as stationFold, signedBytes, sigValid, validKeyId, verifyWith } from "../../shared/lock.ts";
import { WS, bases, genesisOf, nextOf, people, rng, spare } from "./lock-chains.ts";
import { admit, fold } from "./lock-oracle.ts";
import * as rules from "../../shared/rules-runtime.ts";

// Memoize deterministic signature verification & SHA-256 across repeated prefix folds (same pattern as lock-world-sim.ts
// and rules-fork-check.ts: each prefix re-verifies every earlier entry's identical bytes).
const checkedVerify = new Map<string, boolean>();
const keptPubKeys = new Map<string, ReturnType<typeof createPublicKey>>();
const keptVerify: Verify = (alg, key, signature, message) => {
  const id = `${alg} ${key.toString("base64")} ${signature.toString("base64")} ${message.toString("base64")}`;
  const known = checkedVerify.get(id);
  if (known !== undefined) return known;
  const k = `${alg === "Ed25519" ? "e" : "p"}${key.toString("base64")}`;
  let pub = keptPubKeys.get(k);
  if (pub === undefined) {
    pub = alg === "Ed25519"
      ? createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") }, format: "jwk" })
      : createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.subarray(1, 33).toString("base64url"), y: key.subarray(33).toString("base64url") }, format: "jwk" });
    if (keptPubKeys.size >= 10_000) keptPubKeys.clear();
    keptPubKeys.set(k, pub);
  }
  let ok: boolean;
  try {
    ok = alg === "Ed25519" ? nodeVerify(null, message, pub, signature) : nodeVerify("sha256", message, { key: pub, dsaEncoding: alg === "ES256-der" ? "der" : "ieee-p1363" }, signature);
  } catch {
    ok = false;
  }
  if (checkedVerify.size >= 500_000) checkedVerify.clear();
  checkedVerify.set(id, ok);
  return ok;
};
verifyWith(keptVerify);
after(() => verifyWith(null));

const hashed = new Map<string, string>();
const checkedSig = new Map<string, boolean>();
const crypto = {
  sha256Hex: (s: string) => {
    let h = hashed.get(s);
    if (h === undefined) {
      if (hashed.size > 100_000) hashed.clear();
      h = createHash("sha256").update(s).digest("hex");
      hashed.set(s, h);
    }
    return h;
  },
  sigValid: (sig: any, hash: string, origins: string[], rp: string, passkey: boolean) => {
    const id = `${JSON.stringify(sig)}|${hash}|${origins.join(",")}|${rp}|${passkey}`;
    let ok = checkedSig.get(id);
    if (ok === undefined) {
      if (checkedSig.size > 300_000) checkedSig.clear();
      ok = sigValid(sig, hash, origins, rp, passkey);
      checkedSig.set(id, ok);
    }
    return ok;
  },
  validKeyId, endpointProof,
};

/// The TypeScript state in the Pion wire format (maps as [key, value] pairs in their order).
function plain(s: LockState): unknown {
  const pairs = <V>(m: Map<string, V>) => [...m].map(([k, v]) => [k, v]);
  return JSON.parse(JSON.stringify({
    ws: s.ws, seq: s.seq, head: s.head, genesis: s.genesis, origins: s.origins, rp_id: s.rp_id, cloud_keys: s.cloud_keys,
    members: pairs(s.members), devices: pairs(s.devices), signKeys: pairs(s.signKeys), passkeys: pairs(s.passkeys), signed: [...s.signed],
    stations: pairs(s.stations), gateways: [...s.gateways], persons: pairs(s.persons), disabled: s.disabled,
  }));
}

const tsFold = (entries: Entry[], now: number | null, f = fold) => {
  try {
    return { state: plain(f(entries, now)) };
  } catch (e) {
    return { error: (e as Error).message };
  }
};

const SEEDS = Number(process.env.RULES_SEEDS ?? 50);

test("the Pion lock rules fold every prefix of random chains as the TypeScript did, and admit the same devices", () => {
  let folded = 0, refused = 0;
  const t0 = performance.now(); let tsMs = 0, pionMs = 0;
  const reasons = new Map<string, number>();
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed);
    // A refused entry is dropped (as a station drops it): the next is made after the last kept.
    const kept: Entry[] = [genesisOf(r)];
    for (let i = 1; i <= 30; i++) {
      const next = nextOf(r, kept.at(-1)!, i);
      const tried = [...kept, next];
      let got!: ReturnType<typeof tsFold>;
      for (const now of [null, 1000 + 20 * 60]) {
        let t = performance.now();
        const ts = tsFold(tried, now);
        tsMs += performance.now() - t;
        if (now === null) got = ts;
        t = performance.now();
        const pion = JSON.parse(JSON.stringify(rules.fold_js(tried, now, crypto)));
        pionMs += performance.now() - t;
        assert.deepEqual(pion, ts, `seed ${seed}, entry ${i} (${next.kind}), now ${now}`);
        assert.deepEqual(tsFold(tried, now, stationFold), ts, `station: seed ${seed}, entry ${i} (${next.kind}), now ${now}`);
      }
      if ("state" in got) {
        kept.push(next);
        folded++;
      } else {
        refused++;
        reasons.set(got.error!, (reasons.get(got.error!) ?? 0) + 1);
      }
    }
    // Every device, with and without its proof, at a time before and after a web page's runs out: the same answers.
    const s = fold(kept, null);
    const queries: { sub: string; endpoint: string; base?: string; proof?: string; now: number }[] = [];
    for (const [i, who] of [...bases, ...spare].entries()) {
      const endpoint = spare[(i + 1) % spare.length]!.hex;
      const proof = who.sign(endpointBytes(WS, endpoint));
      for (const sub of people) {
        for (const now of [2000, 1000 + 35 * 86400]) queries.push({ sub, endpoint, base: who.hex, proof, now }, { sub, endpoint: who.hex, now });
      }
    }
    const answers = (s: LockState, f: typeof admit) => queries.map((q) => {
      try {
        const a = f(s, q, q.now);
        return { device: a.device.id, role: a.role };
      } catch (e) {
        return { refusal: (e as Error).message };
      }
    });
    const ts = answers(s, admit);
    assert.deepEqual(JSON.parse(JSON.stringify(rules.admit_js(kept, null, queries, crypto))), ts, `seed ${seed}: admitted otherwise`);
    assert.deepEqual(answers(stationFold(kept, null), stationAdmit), ts, `station: seed ${seed}: admitted otherwise`);
  }
  if (process.env.RULES_TRACE) console.error(`${Math.round(performance.now() - t0)} ms: TypeScript folds ${Math.round(tsMs)} ms, Pion ${Math.round(pionMs)} ms; ${folded} taken, ${refused} refused`, [...reasons].sort((a, b) => b[1] - a[1]));
  // (the chains try both: most entries refused would test little)
  assert.ok(folded > SEEDS * 5 && refused > SEEDS * 5, `${folded} taken, ${refused} refused`);
});
