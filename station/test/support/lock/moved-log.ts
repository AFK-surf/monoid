// A person's own log, made with real keys as their device keeps it, and what signs it and a workspace's old chain: for the
// tests whose lock moved to its people's logs (lock-moved-world.ts makes a whole such workspace of these).
import { createHash, generateKeyPairSync, sign as nodeSign, type KeyObject } from "node:crypto";
import { type Entry, bodyHash, entryHash, signedBytes, wsTag } from "../../../../shared/lock.ts";

export const WS = "01HMOVEDMOVEDMOVEDMOVEDMOV";

const hexOf = (k: KeyObject) => Buffer.from(k.export({ format: "jwk" }).x as string, "base64url").toString("hex");
export function ed() {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const hex = hexOf(publicKey);
  return { hex, id: `ed25519:${hex}`, sign: (bytes: Buffer) => nodeSign(null, bytes, privateKey).toString("hex") };
}
export type Key = ReturnType<typeof ed>;
export const signed = (e: Omit<Entry, "sig">, key: Key): Entry => ({ ...e, sig: { key: key.id, alg: "Ed25519", sig: key.sign(signedBytes(entryHash(e as Entry))) } });

/// A device: its key on its person's log (which signs that log alone), the key it signs a workspace's things with
/// (`signer`: a chain's entries, a vault's versions and certificates; its log says it as `sign_key`) and its base key
/// (its id). Three keys, as a device has: one key for the first two hid that a moved state named a device by the
/// wrong one (2026-11-13).
export type Dev = { key: Key; signer: Key; base: Key };
export const dev = (): Dev => ({ key: ed(), signer: ed(), base: ed() });
let salts = 0;
const salt = () => createHash("sha256").update(`salt ${salts++} ${Math.random()}`).digest("hex").slice(0, 32);

/// A person's own log, as kept by them: entries signed after its head, and the bodies of the statements they made.
export class Log {
  readonly sub: string;
  readonly app: Dev;
  entries: Entry[];
  /// The statements' bodies of each workspace, by their hash, in the order made.
  bodies = new Map<string, any>();
  at = 1000;
  constructor(sub: string, app: Dev = dev()) {
    this.sub = sub;
    this.app = app;
    this.entries = [signed({ v: 1, ws: `person:${sub}`, seq: 0, prev: null, at: this.at, kind: "genesis", body: { sub, device: { key: app.key.id, id: app.base.hex, label: `${sub}'s app`, sign_key: app.signer.id } } }, app.key)];
  }
  get genesis() {
    return entryHash(this.entries[0]!);
  }
  get head() {
    return this.entries.at(-1)!;
  }
  /// One more entry after the head, signed by `by` (the first device by default).
  add(kind: string, body: unknown, by: Key = this.app.key, at = this.at): Entry {
    const e = signed({ v: 1, ws: `person:${this.sub}`, seq: this.head.seq + 1, prev: entryHash(this.head), at, kind, body }, by);
    this.entries.push(e);
    return e;
  }
  /// A statement of workspace `ws` (`kind` and what it says): its body, naming the latest statement of the tag before
  /// it (`prev`), and its commitment after the head. Its body's hash.
  say(kind: string, what: Record<string, unknown>, ws = WS): { body: any; h: string; entry: Entry } {
    const t = wsTag(ws, this.genesis);
    let prev: string | null = null;
    // (a succession is a leaf beside the statements, pion/rules roster.pion: never another's `prev`)
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (e.kind === "ws" && e.body.t === t && this.bodies.get(e.body.h)?.kind !== "succeed") {
        prev = e.body.h;
        break;
      }
    }
    const body = { ws, kind, ...what, prev, salt: salt() };
    const h = bodyHash(body)!;
    this.bodies.set(h, body);
    return { body, h, entry: this.add("ws", { t, h }) };
  }
}
