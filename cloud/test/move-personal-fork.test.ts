import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./harness.ts";
import { signer } from "./lock-signer.ts";
import { entryHash, type Entry } from "../../shared/lock.ts";
import type { PersonalEntry } from "../src/personal-lock.ts";

const ph = (e: PersonalEntry) => entryHash(e as unknown as Entry);

test("an account export keeps personal-lock CAS state and prior chain across cloud move import", async () => {
  const h = await harness();
  const into = await harness({ moving: true, signingKey: h.signingKey });
  try {
    const tokens = await h.login("alice");
    const owner = signer(tokens.subject), b = signer(tokens.subject), c = signer(tokens.subject);
    const ws = `person:${tokens.subject}`;
    const g1 = await owner.entry(ws, null, "genesis", { sub: tokens.subject, device: { key: owner.key, id: "ab".repeat(32), label: "owner" } }) as unknown as PersonalEntry;
    const e1 = await owner.entry(ws, g1 as any, "device", { key: b.key, id: "bc".repeat(32), label: "b" }) as unknown as PersonalEntry;
    const g2 = await c.entry(ws, null, "genesis", { sub: tokens.subject, device: { key: c.key, id: "cd".repeat(32), label: "c" } }) as unknown as PersonalEntry;

    const account = await h.object("ACCOUNTS", tokens.subject);
    assert.ok("entries" in await account.appendPersonalLock(tokens.subject, [g1, e1], { cas: true }));
    assert.ok("entries" in await account.appendPersonalLock(tokens.subject, [g2], { cas: true, replace: ph(g1) }));

    const read = async (cloud: typeof h) => {
      const response = await cloud.fetch("/v1/admin/move/export", { method: "POST", headers: { authorization: `Bearer ${cloud.adminToken}` } });
      assert.equal(response.status, 200);
      return await response.json() as { directory: Record<string, unknown>; accounts: Record<string, Record<string, unknown>> };
    };
    const snapshot = await read(h);
    const exported = snapshot.accounts[tokens.subject]!;
    assert.deepEqual(exported["personal-lock"], [g2], "active chain is exported");
    assert.deepEqual(exported["personal-lock-prior"], [g1, e1], "saved prior chain survives cloud move");
    assert.equal(exported["personal-lock-from-replace"], true, "fromReplace flag survives cloud move");
    assert.equal(exported["personal-lock-strict"], true, "strict CAS latch survives cloud move");

    const write = async (value: typeof snapshot) => {
      const response = await into.fetch("/v1/admin/move/import", {
        method: "POST", headers: { authorization: `Bearer ${into.adminToken}`, "content-type": "application/json" }, body: JSON.stringify(value),
      });
      assert.equal(response.status, 200);
    };
    await write(snapshot);
    assert.deepEqual(await read(into), snapshot, "destination keeps the full personal-lock CAS state");

    // Verify imported Account DO serves the active chain and still allows a live device on `prior` to reclaim it.
    const accountInto = await into.object("ACCOUNTS", tokens.subject);
    assert.deepEqual(await accountInto.personalLock(), [g2]);
    const d = signer(tokens.subject);
    const reclaimEntry = await owner.entry(ws, e1 as any, "device", { key: d.key, id: "de".repeat(32), label: "d" }) as unknown as PersonalEntry;
    const reclaimRes = await accountInto.appendPersonalLock(tokens.subject, [reclaimEntry], { cas: true }) as { head: { genesis: string; seq: number }; entries: PersonalEntry[]; reclaimed?: boolean };
    assert.equal(reclaimRes.reclaimed, true);
    assert.equal(reclaimRes.head.genesis, ph(g1));
    assert.equal(reclaimRes.head.seq, 2);

    const older = { ...exported };
    delete older["personal-lock-prior"];
    delete older["personal-lock-from-replace"];
    delete older["personal-lock-strict"];
    const olderSnapshot = { ...snapshot, accounts: { ...snapshot.accounts, [tokens.subject]: older } };
    await write(olderSnapshot);
    assert.deepEqual(await read(into), olderSnapshot, "importing an older snapshot clears destination's extra personal-lock keys");
  } finally {
    await h.close();
    await into.close();
  }
});
