// Of a teammate's personal chains of other geneses (outside security mode, GET /vault/boxes of several stations),
// which the core goes by (src/views/vault.ts `mergeMemberChains`): the same rule as the station's (station/src/cloud/
// vault-lock.ts `chosen`): those any own vault's signer is on, then those a box certificate checks against, never a
// time a signer wrote nor the order they came in; several left, all kept and only the devices on every one let in.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import { type Entry, entryHash } from "../src/lock.ts";
import { PersonalLock, checkChain } from "../src/personal-lock.ts";
import { Runner } from "../src/runtime.ts";
import { FakeHost } from "../src/testing.ts";
import { chainsOf, mergeMemberChains, sharedDevices } from "../src/views/vault.ts";

const SUB = "s1";

/// A device of s1's with a signer of its own (`sign`): its lock, begun by itself or put on another's by `on`.
function device(fill: number) {
  const host = new FakeHost();
  host.appKeys = true;
  host.randomBytes = (b: Uint8Array) => void b.fill(fill);
  const sealed = new Map<string, Uint8Array>();
  host.secureSet = (key: string, value: Uint8Array) => Effect.sync(() => void sealed.set(key, value));
  host.secureGet = (key: string) => Effect.succeed(sealed.get(key) ?? null);
  host.secureAsk = () => Effect.void;
  const runner = new Runner(host.time.clock);
  const kept = { entries: [] as Entry[] };
  const id = fill.toString(16).padStart(2, "0").repeat(32);
  const sign = `ed25519:${(fill + 1).toString(16).padStart(2, "0").repeat(32)}`;
  const lock = new PersonalLock({
    host, runner, device: () => Effect.succeed(id), label: () => id.slice(0, 4), changed: () => {}, signKey: () => sign,
    cloud: (_s, method, _p, body) => Effect.sync(() => (method === "GET" ? kept : (kept.entries = [...kept.entries.slice(0, (body as { entries: Entry[] }).entries[0]!.seq), ...(body as { entries: Entry[] }).entries], kept))),
  });
  return { lock, runner, id, sign };
}

test("a teammate's two geneses: by an own vault's signer on one alone; else both kept, whichever came first, and only the device on both let in", async () => {
  const desk = device(0x31), phone = device(0x41);
  await desk.runner.run(desk.lock.refresh(SUB));
  await desk.runner.run(desk.lock.begin(SUB, "why"));
  await phone.runner.run(phone.lock.refresh(SUB));
  await phone.runner.run(phone.lock.begin(SUB, "why"));
  const deskKey = desk.lock.keyId(SUB)!;
  const a = desk.lock.pinnedOf(SUB) as Entry[];
  const b = await phone.runner.run(phone.lock.addDevice(SUB, { key: deskKey, id: desk.id, label: "desk", sign_key: desk.sign }, "why"));
  const vault = (key: string) => ({ v1: { owner: SUB, deleted: false, sig: { key } } }) as never;
  const roots = (cs: Entry[][] | null) => (cs ?? []).map((c) => entryHash(c[0]!));
  const both = [entryHash(a[0]!), entryHash(b[0]!)].sort();
  const let_in = (cs: Entry[][] | null) => sharedDevices((cs ?? []).map((c) => [...checkChain(c, SUB)!.devices.values()])).map((d) => d.id);
  for (const [x, y] of [[a, b], [b, a]] as const) {
    // (signed by the phone's signer, on B alone: B, its devices)
    const signedB = mergeMemberChains([x], [y], SUB, "ws", vault(phone.sign), []);
    assert.deepEqual(roots(signedB), [entryHash(b[0]!)]);
    assert.deepEqual(new Set(let_in(signedB)), new Set([desk.id, phone.id]));
    // (signed by the desktop's, on both, or no vault at all: nothing signed tells them apart, both kept, the smaller
    // genesis first, and only the desktop, on both, let in; the phone, on B alone, not)
    for (const vaults of [vault(desk.sign), {}]) {
      const kept = mergeMemberChains([x], [y], SUB, "ws", vaults, []);
      assert.deepEqual(roots(kept), both);
      assert.deepEqual(let_in(kept), [desk.id]);
      // (as GET /vault/boxes says several: a list of chains)
      assert.deepEqual(roots(mergeMemberChains([], chainsOf([x, y]), SUB, "ws", vaults, [])), both);
    }
  }
  desk.runner.shutdown();
  phone.runner.shutdown();
});
