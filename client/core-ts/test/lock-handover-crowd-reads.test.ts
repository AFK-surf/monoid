// Incremental lock-read tests for large moved workspaces (50 and 300 members), split out from test/lock-handover.test.ts
// so check-core slices balance across workers.
// What a read of a moved workspace asks (the brief of 2026-11-15: each read asked each station for every log and every
// body whole, 66 KB at 50 members, 1.3 MB at 1000, nothing changed): by their heads, then only what changed.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { type Entry as StationEntry, entryHash as stationHash } from "../../../shared/lock.ts";
import { dev } from "../../../station/test/lock-moved-world.ts";
import { crypto } from "../src/personal-lock.ts";
import { held, inForceOf, read } from "../src/views/lock.ts";
import { MbLockStation } from "./mb-lock-station.ts";
import { onLog, setUp, takeChain } from "./lock-handover-world.ts";

/// The chain moved as an owner's device moves it (`moved` signed by this device's signer), taken by every station.
const movedByStations = async (w: Awaited<ReturnType<typeof setUp>>) => {
  w.after(w.signer, "moved", { root: w.gMe });
  for (const c of Object.values(w.stations)) await c.takeLock([...w.chain], null, true);
  await w.run(read(w.inner, "ws"));
  assert.equal(held(w.inner, "ws")?.entries.at(-1)?.kind, "moved", "the chain held moved");
};

/// The devices station `c`'s state names that the state here does not (by id), and those here it does not.
const devicesApart = async (w: Awaited<ReturnType<typeof setUp>>, c: MbLockStation) => {
  const here = inForceOf(w.inner, "ws").f.devices, there = (await c.locked(null))!.state!.devices;
  return { missing: [...there.keys()].filter((id) => !here.has(id)).length, extra: [...here.keys()].filter((id) => !there.has(id)).length };
};

/// The lock's reads of the logs and bodies asked since `from`, a line each: `<station> <method> <path> <body sent>`.
const readsOf = (w: Awaited<ReturnType<typeof setUp>>, from: number) =>
  w.st.asked.slice(from).filter((a) => /^\/lock\/(logs|bodies|heads|given)$/.test(a.path) && !(a.method === "POST" && a.path === "/lock/bodies")).map((a) => `${a.at.slice(-1)} ${a.method} ${a.path}${a.method === "POST" ? ` ${a.body}` : ""}`).sort();

/// Requests and bytes answered of a read since `from` (every /lock route), printed.
const weighed = (w: Awaited<ReturnType<typeof setUp>>, from: number, n: number, what: string) => {
  const asked = w.st.asked.slice(from).filter((a) => a.path.startsWith("/lock"));
  const by = new Map<string, { n: number; got: number }>();
  for (const a of asked) {
    const k = `${a.method} ${a.path.split("?")[0]}`;
    const x = by.get(k) ?? { n: 0, got: 0 };
    x.n++, x.got += a.got ?? 0;
    by.set(k, x);
  }
  console.log(`READ N=${n} ${what}: ${asked.length} requests ${asked.reduce((t, a) => t + (a.got ?? 0), 0)} B [${[...by].map(([k, x]) => `${k} x${x.n} ${x.got} B`).join(", ")}]`);
};

for (const n of [50, 300]) {
  test(`a moved workspace of ${n} members read: nothing changed, nothing asked; one log grown, that log alone of each station; a statement, its body and its signer's log; a station from before, whole`, async () => {
    const w = await setUp({ crowd: n - 3, early: true, bobOwner: true });
    await movedByStations(w);
    await w.run(read(w.inner, "ws"));
    // (each step weighed and checked, what was wrong said at the end: so a run on code of before weighs them all)
    const wrong: string[] = [];
    const check = (got: unknown, want: unknown, what: string) => {
      if (JSON.stringify(got) !== JSON.stringify(want)) wrong.push(`${what}: ${JSON.stringify(got).slice(0, 400)}`);
    };
    let from = w.st.asked.length;
    await w.run(read(w.inner, "ws"));
    weighed(w, from, n, "nothing changed");
    check(readsOf(w, from), ["A GET /lock/heads", "B GET /lock/heads"], "nothing changed: the heads alone");
    // one member's log grows (a phone put on it), brought to A and B
    const m = w.crowd[3]!;
    onLog(m, dev(), `${m.sub}'s phone`);
    await takeChain(w, [m]);
    from = w.st.asked.length;
    await w.run(read(w.inner, "ws"));
    weighed(w, from, n, "one log grown");
    const asks = (logs: string[], bodies: string[]) => JSON.stringify({ logs, bodies });
    check(readsOf(w, from), ["A GET /lock/heads", `A POST /lock/given ${asks([m.genesis], [])}`, "B GET /lock/heads", `B POST /lock/given ${asks([m.genesis], [])}`], "that log alone, of each");
    check((await devicesApart(w, w.stations.A)).missing, 0, "the phone in force here");
    // one statement: bob, an owner, takes xena out
    const movedEntry = held(w.inner, "ws")!.entries.at(-1)!;
    const said = w.bob.say("member.remove", { sub: "r3", cancels: [stationHash(movedEntry as unknown as StationEntry)] }, "ws");
    for (const c of Object.values(w.stations)) await c.bring(w.bob, true, "ws");
    from = w.st.asked.length;
    await w.run(read(w.inner, "ws"));
    weighed(w, from, n, "one statement");
    check(readsOf(w, from), ["A GET /lock/heads", `A POST /lock/given ${asks([w.bob.genesis], [said.h])}`, "B GET /lock/heads", `B POST /lock/given ${asks([w.bob.genesis], [said.h])}`], "its body and its signer's log");
    check(inForceOf(w.inner, "ws").f.members.has("r3"), false, "xena out here");
    // nothing changed again, a body held: a read hashes it once as kept here, the next hashes no body again (the
    // rules' body_hash_js hashes a body's canonical text by the crypto it is given, `sha256Hex`: counted by what it
    // hashes, a statement's body)
    await w.run(read(w.inner, "ws"));
    const hashed = { bodies: 0 };
    const original = crypto.sha256Hex;
    const sha = mock.method(crypto, "sha256Hex", (text: string) => {
      try {
        const v = JSON.parse(text);
        if (v !== null && typeof v === "object" && "salt" in v && "kind" in v && !("sig" in v)) hashed.bodies++;
      } catch {
        // (not JSON: not a body)
      }
      return original(text);
    });
    from = w.st.asked.length;
    await w.run(read(w.inner, "ws"));
    sha.mock.restore();
    weighed(w, from, n, "nothing changed, a body held");
    check(readsOf(w, from), ["A GET /lock/heads", "B GET /lock/heads"], "nothing changed again: the heads alone");
    console.log(`READ N=${n} bodies hashed in a read with nothing changed: ${hashed.bodies}`);
    check(hashed.bodies, 0, "no body hashed again");
    // B from before: read whole there
    w.st.noHeads.add("B");
    from = w.st.asked.length;
    await w.run(read(w.inner, "ws"));
    weighed(w, from, n, "B from before");
    check(readsOf(w, from), ["A GET /lock/heads", "B GET /lock/bodies", "B GET /lock/logs"], "B whole");
    assert.deepEqual(wrong, []);
  });
}
