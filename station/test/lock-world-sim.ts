// The workspace lock's people, keys, entries and draws, alike in every world of the lock: the models of the rules
// (lock-fork-choice-model.ts, lock-roster-model.ts, lock-roster4-model.ts, rules-fork-check.ts) draw their worlds from
// them, and lock-world-stations.ts runs the Node station's own code through a world of them.
import { createPrivateKey, createPublicKey, sign as nodeSign, verify as nodeVerify } from "node:crypto";
import { type Entry, type Verify, entryHash, signedBytes, verifyWith } from "../../shared/lock.ts";

/// A signature's check kept by what it checked (cloud/lock.ts `verifyWith`, as a station gives its addon's): the worlds,
/// the models and their runners (lock-roster4-model.ts, rules-fork-check.ts: every thread that imports this) fold the
/// same chains again and again at each look, and checking the same signatures over took a third of rules-fork's time
/// (2026-11-16, Studio: `verifyOneShot` 29% of its jobs' CPU on the main thread). The same key, signature and bytes
/// always check the same, so nothing a check says changes; only node's own checks, never the addon's
/// (verify-native.test.ts sets its own).
const checked = new Map<string, boolean>();
const keptKeys = new Map<string, ReturnType<typeof createPublicKey>>();
const keptVerify: Verify = (alg, key, signature, message) => {
  const id = `${alg} ${key.toString("base64")} ${signature.toString("base64")} ${message.toString("base64")}`;
  const known = checked.get(id);
  if (known !== undefined) return known;
  const k = `${alg === "Ed25519" ? "e" : "p"}${key.toString("base64")}`;
  let pub = keptKeys.get(k);
  if (pub === undefined) {
    pub = alg === "Ed25519"
      ? createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: key.toString("base64url") }, format: "jwk" })
      : createPublicKey({ key: { kty: "EC", crv: "P-256", x: key.subarray(1, 33).toString("base64url"), y: key.subarray(33).toString("base64url") }, format: "jwk" });
    if (keptKeys.size >= 10_000) keptKeys.clear();
    keptKeys.set(k, pub);
  }
  let ok: boolean;
  try {
    ok = alg === "Ed25519" ? nodeVerify(null, message, pub, signature) : nodeVerify("sha256", message, { key: pub, dsaEncoding: alg === "ES256-der" ? "der" : "ieee-p1363" }, signature);
  } catch {
    ok = false;
  }
  if (checked.size >= 500_000) checked.clear();
  checked.set(id, ok);
  return ok;
};
verifyWith(keptVerify);

const WS = "01HWORLDWORLDWORLDWORLDWOR";
/// The workspace s0 and s1 joined besides their home one.
const WB = "01HWORLDWORLDWORLDWORLDWOB";
const ORIGIN = "https://app.still.fail";
/// When a world starts (unix ms); its clock moves only as its steps say.
const START = Date.UTC(2026, 10, 4, 9, 0, 0);
/// A seeded random (mulberry32): the same seed, the same draws.
class Rng {
  #s: number;
  constructor(seed: number) {
    this.#s = seed >>> 0;
  }
  next(): number {
    let t = (this.#s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(n: number): number {
    return Math.floor(this.next() * n);
  }
}

const keyCache = new Map<number, { hex: string; id: string; sign: (bytes: Buffer) => string }>();
/// An Ed25519 key made from `n`, the same every run: a device's base key, an app's signing key, a station's.
function key(n: number) {
  const cached = keyCache.get(n);
  if (cached !== undefined) return cached;
  const seed = Buffer.alloc(32);
  seed.writeUInt32BE(n, 28);
  const privateKey = createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8" });
  const hex = Buffer.from(createPublicKey(privateKey).export({ format: "jwk" }).x as string, "base64url").toString("hex");
  const out = { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
  keyCache.set(n, out);
  return out;
}
type Key = ReturnType<typeof key>;

const signed = (e: Omit<Entry, "sig">, by: Key): Entry => ({ ...e, sig: { key: by.id, alg: "Ed25519", sig: by.sign(signedBytes(entryHash(e as Entry))) } });
const after = (chain: Entry[], at: number, kind: string, body: unknown): Omit<Entry, "sig"> => {
  const head = chain.at(-1)!;
  return { v: 1, ws: head.ws, seq: head.seq + 1, prev: entryHash(head), at, kind, body };
};

/// The people: alice the owner, bob an admin, carol a member, each with an app that signs. Devices they may approve:
/// each person's two more (a phone, a laptop), each with a signing key of its own, which signs only once it was taken
/// out again (`stale`). Eve is nobody's: only a forger names her device. Each spare has a device of its person's that
/// only it approves, after it was removed (`mal`).
const PEOPLE = [
  { sub: "alice", role: "owner" },
  { sub: "bob", role: "admin" },
  { sub: "carol", role: "member" },
] as const;
const signers = PEOPLE.map((p, i) => ({ ...p, app: key(100 + i), signer: key(200 + i) }));
const spare = PEOPLE.flatMap((p, i) => [0, 1].map((j) => ({ sub: p.sub as string, base: key(300 + i * 10 + j), signer: key(400 + i * 10 + j), name: `${p.sub}'s ${j === 0 ? "phone" : "laptop"}` })));
const mal = spare.map((d, j) => ({ sub: d.sub, base: key(600 + j), name: `${d.name}'s accomplice` }));
const eve = { sub: "carol", base: key(900) };
const eveKey = key(901);
const stationKeys = [0, 1, 2].map((i) => key(500 + i));
const N = stationKeys.length;

/// Every device a station may be asked to let in, in one order (a step picks by its place).
const everyDevice = [...spare, { ...eve, name: "eve's" }, ...signers.map((s) => ({ sub: s.sub as string, base: s.app, name: `${s.sub}'s app` })), ...mal];

/// Who signed an entry, in words.
const signerName = (e: Entry): string => {
  const k = e.sig?.key;
  return signers.find((s) => s.signer.id === k)?.sub ?? spare.find((d) => d.signer.id === k)?.name ?? (k === eveKey.id ? "a forger" : "someone");
};
const deviceName = (hex: unknown): string => everyDevice.find((d) => d.base.hex === hex)?.name ?? `device ${String(hex).slice(0, 8)}`;
/// One entry in words: its place, who signed it, what it says, its hash's start.
const said = (e: Entry): string => {
  const b = e.body as any;
  const what = e.kind === "device" || e.kind === "device.remove" ? `${e.kind} ${deviceName(b?.id)}` : e.kind === "member" ? `member ${b?.sub} ${b?.role}` : e.kind.startsWith("station") ? `${e.kind} s${stationKeys.findIndex((k) => k.hex === b?.key)}` : e.kind;
  return `${e.seq} ${signerName(e)}: ${what} #${entryHash(e).slice(0, 6)}`;
};
const chainSaid = (c: Entry[]): string => (c.length === 0 ? "no lock" : `#${entryHash(c[0]!).slice(0, 6)} [${c.slice(1).map(said).join("; ")}]`);

const genesisOf = (ws: string, members: number[]) => signed({
  v: 1, ws, seq: 0, prev: null, at: START / 1000, kind: "genesis", body: {
    owner: "alice", origins: [ORIGIN], rp_id: "app.still.fail", cloud_keys: { keys: [] },
    members: PEOPLE.map((p) => ({ sub: p.sub, email: `${p.sub}@x`, role: p.role })),
    devices: signers.map((s) => ({ id: s.app.hex, sub: s.sub, kind: "app", label: s.sub, sign_key: s.signer.id })),
    passkeys: [], stations: members.map((i) => ({ key: stationKeys[i]!.hex, name: `s${i}` })), gateways: [],
  },
}, signers[0]!.signer);

export { N, ORIGIN, Rng, START, WB, WS, after, chainSaid, everyDevice, eve, eveKey, genesisOf, key, mal, said, signed, signers, spare, stationKeys };
export type { Key };
