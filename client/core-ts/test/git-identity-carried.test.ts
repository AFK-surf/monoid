// A person's Git commit identity (`user.name` and `user.email`) carried by their own devices (src/views/git-identity.ts)
// to every station of every workspace of theirs, over the station's `/git-identities` routes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Effect } from "effect";
import type { Inner } from "../src/core.ts";
import { parseCall } from "../src/core/calls.ts";
import { handlers } from "../src/core/execute.ts";
import { CoreError } from "../src/error.ts";
import { holdLanguage } from "../src/i18n.ts";
import { computed } from "../src/reactive.ts";
import { type GitIdentityViews, install } from "../src/views/git-identity.ts";

holdLanguage();

const stationClock = { now: 10_000 };

type Stored = { gitName: string | null; gitEmail: string | null; updatedAt: number };
type Rig = {
  address: string;
  name: string;
  kept: Map<string, Stored>;
  before?: boolean;
  readOnly?: boolean;
  failOnce?: string;
};

const rig = (address: string, name: string, more: Partial<Rig> = {}): Rig => ({
  address,
  name,
  kept: new Map(),
  ...more,
});

function device(
  rigs: Rig[],
  owners: Record<string, string>,
  opts: {
    accounts?: { sub: string; email: string; name: string; picture: string }[];
    localClockOffsetMs?: number;
  } = {},
) {
  const accounts = opts.accounts ?? [{ sub: "me", email: "lin@example.com", name: "Lin", picture: "" }];
  const clockOffset = opts.localClockOffsetMs ?? 0;
  const records = new Map<string, unknown>();
  const up = new Set(rigs.map((s) => s.address));
  const queue: Effect.Effect<unknown, unknown>[] = [];
  const asked: string[] = [];
  let puts = 0;
  const also: {
    read: (a: string) => Effect.Effect<void, CoreError>;
    event: (a: string, n: string, d: unknown) => void;
    resumed: (a: string) => Effect.Effect<void, CoreError>;
  }[] = [];

  const inner = {
    provider: { kind: "stillfail" },
    data: {
      record: (t: string, k: string) => records.get(`${t}:${k}`),
      put: (t: string, k: string, v: unknown) => {
        puts += 1;
        records.set(`${t}:${k}`, v);
      },
      shared: (topic: { workspace: string }) => ({
        stations: rigs
          .filter((s) => s.address.startsWith(`${topic.workspace}/`))
          .map((s) => ({ id: s.address.split("/")[1], name: s.name })),
      }),
    },
    stations: {
      also,
      link: (a: string) => ({ addr: { toString: () => a } }),
      reachable: (a: string) => up.has(a),
      requests: {
        call: (addr: { toString(): string }, method: string, path: string, body: { gitName?: string | null; gitEmail?: string | null } | null) =>
          Effect.suspend((): Effect.Effect<unknown, CoreError> => {
            const s = rigs.find((x) => x.address === addr.toString())!;
            const sub = owners[s.address.split("/")[0]!]!;
            const email = accounts.find((a) => a.sub === sub)?.email ?? `${sub}@example.com`;
            asked.push(`${method} ${s.address}`);
            assert.equal(path, "/git-identities");
            if (!up.has(s.address)) return Effect.fail(new CoreError("offline", "not reached"));
            if (s.failOnce) {
              const msg = s.failOnce;
              s.failOnce = undefined;
              return Effect.fail(new CoreError("http_502", msg, 502));
            }
            if (s.before) return Effect.fail(new CoreError("http_404", "no route GET /git-identities", 404));
            if (method === "GET") {
              const cur = s.kept.get(sub);
              return Effect.succeed({
                members: cur ? [{ email, ...cur }] : [],
                me: cur ? { email, ...cur } : { email, gitName: null, gitEmail: null, updatedAt: null },
              });
            }
            if (s.readOnly) return Effect.fail(new CoreError("http_403", "read-only", 403));
            if (method === "DELETE") {
              const removed = s.kept.delete(sub);
              return Effect.succeed({ email, removed });
            }
            const next: Stored = {
              gitName: body?.gitName ?? null,
              gitEmail: body?.gitEmail ?? null,
              updatedAt: ++stationClock.now,
            };
            s.kept.set(sub, next);
            return Effect.succeed({ member: { email, ...next } });
          }),
      },
    },
    scheduler: { enqueue: (_l: string, _k: string, _p: number, e: Effect.Effect<unknown, unknown>) => void queue.push(e) },
    workspaces: { owner: (ws: string) => owners[ws] ?? null, owned: () => Object.entries(owners) },
    accounts: { list: () => accounts },
    host: { nowMs: () => stationClock.now + clockOffset },
  } as unknown as Inner;

  const views: GitIdentityViews = install(inner);
  (inner as { gitIdentity: GitIdentityViews }).gitIdentity = views;
  const settle = async () => {
    while (queue.length > 0) await Effect.runPromise(Effect.ignore(queue.shift()!));
  };

  return {
    views,
    asked,
    up,
    puts: () => puts,
    resetPuts: () => {
      puts = 0;
    },
    shown: (sub = "me") => views.shown(sub),
    read: async (s: Rig) => (await Effect.runPromise(also[0]!.read(s.address)), await settle()),
    resumed: async (s: Rig) => (up.add(s.address), await Effect.runPromise(also[0]!.resumed(s.address)), await settle()),
    firstShow: async (sub = "me") => (views.firstShow(sub), await settle()),
    setMine: async (account: string, params: object) => {
      const done = await Effect.runPromise(
        Effect.result(handlers.gitIdentity!(inner, parseCall("gitIdentity.setMine", { account, ...params }), (() => {}) as never, ["c", 1] as never, null as never)),
      );
      await settle();
      return done;
    },
    clearMine: async (account = "me") => {
      const done = await Effect.runPromise(
        Effect.result(handlers.gitIdentity!(inner, parseCall("gitIdentity.clearMine", { account }), (() => {}) as never, ["c", 1] as never, null as never)),
      );
      await settle();
      return done;
    },
    retry: async (account = "me") => {
      const done = await Effect.runPromise(
        Effect.result(handlers.gitIdentity!(inner, parseCall("gitIdentity.retry", { account }), (() => {}) as never, ["c", 1] as never, null as never)),
      );
      await settle();
      return done;
    },
  };
}

test("set once reaches every station across all workspaces, offline stations receive it on reconnect, and converged resumed sends zero requests", async () => {
  const [a, b, c, other] = [rig("w1/a", "Willow"), rig("w1/b", "Maple"), rig("w2/c", "Cedar"), rig("w3/d", "Other")];
  const d = device([a, b, c, other], { w1: "me", w2: "me", w3: "else" }, {
    accounts: [
      { sub: "me", email: "lin@example.com", name: "Lin", picture: "" },
      { sub: "else", email: "else@example.com", name: "Else", picture: "" },
    ],
  });

  const reactiveName = computed(() => d.shown("me").gitName);
  assert.equal(reactiveName.get(), "");

  // Station b is offline when user saves
  d.up.delete("w1/b");
  const saved = await d.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.equal(saved._tag, "Success");
  assert.equal(reactiveName.get(), "Lin");
  assert.deepEqual([a.kept.get("me")?.gitName, c.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);
  assert.equal(b.kept.size, 0);
  assert.equal(other.kept.size, 0);

  // Station b comes online later -> gets it on resumed
  await d.resumed(b);
  assert.deepEqual([b.kept.get("me")?.gitName, b.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);

  // Once everything has converged, resumed issues ZERO requests
  const askedBefore = d.asked.length;
  for (const s of [a, b, c]) await d.resumed(s);
  assert.equal(d.asked.length, askedBefore, "converged stations must not be re-read on resumed");

  // Clear propagates DELETE to online stations and offline stations on reconnect
  d.up.delete("w1/b");
  const cleared = await d.clearMine("me");
  assert.equal(cleared._tag, "Success");
  assert.deepEqual([d.shown("me").gitName, d.shown("me").gitEmail], ["", ""]);
  assert.equal(a.kept.size, 0);
  assert.equal(c.kept.size, 0);
  assert.equal(b.kept.size, 1);
  await d.resumed(b);
  assert.equal(b.kept.size, 0);
});

test("clear on device B is never undone when device A reconnects, opens link, or shows page", async () => {
  const a = rig("w1/a", "Willow");
  const devA = device([a], { w1: "me" });
  const devB = device([a], { w1: "me" });

  // Both devices start converged with Lin on station a
  await devA.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
  await devB.read(a);
  assert.equal(devB.shown("me").gitName, "Lin");

  // Device B clears
  await devB.clearMine("me");
  assert.equal(a.kept.size, 0);
  assert.equal(devB.shown("me").gitName, "");

  // Device A reconnects (resumed: 0 requests), opens link (read), and opens page (firstShow):
  // must adopt empty and NEVER PUT the stale cached value back!
  const beforeResumed = devA.asked.length;
  await devA.resumed(a);
  assert.equal(devA.asked.length, beforeResumed);
  assert.equal(a.kept.size, 0);

  await devA.read(a);
  assert.equal(a.kept.size, 0, "device A must not resurrect cleared identity on link open");
  assert.deepEqual([devA.shown("me").gitName, devA.shown("me").gitEmail], ["", ""]);

  await devA.firstShow("me");
  assert.equal(a.kept.size, 0, "device A must not resurrect cleared identity on firstShow");
  assert.deepEqual([devA.shown("me").gitName, devA.shown("me").gitEmail], ["", ""]);
});

test("new device reading an older station before a newer station adopts the newer one and converges the older station", async () => {
  const oldSt = rig("w1/a", "Willow");
  const newSt = rig("w1/b", "Maple");
  oldSt.kept.set("me", { gitName: "Old Name", gitEmail: "old@example.com", updatedAt: 1000 });
  newSt.kept.set("me", { gitName: "New Name", gitEmail: "new@example.com", updatedAt: 2000 });

  const fresh = device([oldSt, newSt], { w1: "me" });
  await fresh.read(oldSt);
  assert.equal(fresh.shown("me").gitName, "New Name", "reading oldSt triggers check of newSt and adopts New Name");
  assert.equal(newSt.kept.get("me")?.gitName, "New Name", "old station value must never overwrite newer station");
  assert.equal(oldSt.kept.get("me")?.gitName, "New Name", "older station converges to newest station value");
});

test("two devices editing with a skewed local clock: station updatedAt wins, never local clock", async () => {
  const a = rig("w1/a", "Willow");
  // Device A's local clock is 10 minutes fast!
  const fastDev = device([a], { w1: "me" }, { localClockOffsetMs: 600_000 });
  const normalDev = device([a], { w1: "me" }, { localClockOffsetMs: 0 });

  await fastDev.setMine("me", { gitName: "FastClock", gitEmail: "fast@example.com" });
  assert.equal(a.kept.get("me")?.gitName, "FastClock");

  // Later, normalDev edits -> station assigns a strictly newer station updatedAt
  await normalDev.read(a);
  await normalDev.setMine("me", { gitName: "LaterEdit", gitEmail: "later@example.com" });
  assert.equal(a.kept.get("me")?.gitName, "LaterEdit");

  // fastDev reads station -> adopts LaterEdit instead of overwriting with FastClock
  await fastDev.read(a);
  assert.equal(fastDev.shown("me").gitName, "LaterEdit");
  assert.equal(a.kept.get("me")?.gitName, "LaterEdit");
});

test("two devices editing with one offline: newer online station write is adopted instead of overwritten by stale offline edit", async () => {
  const [stA, stB] = [rig("w1/a", "Willow"), rig("w1/b", "Maple")];
  const devA = device([stA, stB], { w1: "me" });
  const devB = device([stA, stB], { w1: "me" });

  // Both start converged on V1
  await devA.setMine("me", { gitName: "V1", gitEmail: "v1@example.com" });
  await devB.read(stA);
  await devB.read(stB);

  // devA goes offline and edits to A-offline (based on V1's station updatedAt)
  devA.up.delete("w1/a");
  devA.up.delete("w1/b");
  await devA.setMine("me", { gitName: "A-offline", gitEmail: "a@example.com" });

  // Meanwhile devB (online to stB only) edits stB to B-newer
  devB.up.delete("w1/a");
  await devB.setMine("me", { gitName: "B-newer", gitEmail: "b@example.com" });
  assert.equal(stB.kept.get("me")?.gitName, "B-newer");

  // devA comes back online and contacts stB -> sees stB moved past V1 -> adopts B-newer and carries it to stA
  devA.up.add("w1/a");
  await devA.resumed(stB);
  assert.equal(stB.kept.get("me")?.gitName, "B-newer", "stale offline edit must not clobber newer station write");
  assert.equal(devA.shown("me").gitName, "B-newer");
  assert.equal(stA.kept.get("me")?.gitName, "B-newer", "stA converges to B-newer");
});

test("older stations (404) are skipped and named in outdated; upgrading clears outdated; firstShow runs once without timers", async () => {
  const [fresh, old, ro] = [rig("w1/a", "Willow"), rig("w1/b", "Maple", { before: true }), rig("w2/c", "Cedar", { readOnly: true })];
  const d = device([fresh, old, ro], { w1: "me", w2: "me" });

  await d.firstShow("me");
  assert.deepEqual(d.shown("me").outdated, ["Maple"]);
  assert.equal(d.shown("me").error, "");

  // Calling firstShow again does not re-hit already-synced stations
  const countAfterFirst = d.asked.length;
  await d.firstShow("me");
  assert.equal(d.asked.length, countAfterFirst);

  // Save identity: fresh gets it, old stays in outdated without error, ro skips cleanly
  assert.equal((await d.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" }))._tag, "Success");
  assert.equal(fresh.kept.get("me")?.gitName, "Lin");
  assert.deepEqual(d.shown("me").outdated, ["Maple"]);
  assert.equal(d.shown("me").error, "");

  // Converged resumed does not spam any station (fresh, old, or ro)
  const beforeResume = d.asked.length;
  for (const s of [fresh, old, ro]) await d.resumed(s);
  assert.equal(d.asked.length, beforeResume);

  // Station upgrades and opens a fresh link (`read`) -> outdated clears, Lin is preserved everywhere,
  // and the upgraded station receives Lin <lin@example.com> via PUT.
  old.before = false;
  await d.read(old);
  assert.deepEqual(d.shown("me").outdated, []);
  assert.deepEqual([d.shown("me").gitName, d.shown("me").gitEmail], ["Lin", "lin@example.com"]);
  assert.deepEqual([old.kept.get("me")?.gitName, old.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);
  assert.deepEqual([fresh.kept.get("me")?.gitName, fresh.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);

  // Once the upgraded station has received Lin, resumed sends zero requests.
  const afterUpgrade = d.asked.length;
  for (const s of [fresh, old, ro]) await d.resumed(s);
  assert.equal(d.asked.length, afterUpgrade);
});

test("newly joined station receives the saved identity and converges cleanly", async () => {
  const existing = rig("w1/a", "Willow");
  const rigs = [existing];
  const d = device(rigs, { w1: "me" });

  await d.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.deepEqual([existing.kept.get("me")?.gitName, existing.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);

  // A brand-new empty station joins the workspace later
  const joined = rig("w1/b", "Birch");
  rigs.push(joined);
  d.up.add(joined.address);
  await d.read(joined);

  assert.deepEqual([joined.kept.get("me")?.gitName, joined.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);
  assert.deepEqual([d.shown("me").gitName, d.shown("me").gitEmail], ["Lin", "lin@example.com"]);

  // And another newly joined station synced via resumed (not yet met) also receives it
  const joined2 = rig("w1/c", "Cedar");
  rigs.push(joined2);
  await d.resumed(joined2);
  assert.deepEqual([joined2.kept.get("me")?.gitName, joined2.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);

  // Subsequent resumed across all stations sends zero requests
  const before = d.asked.length;
  for (const s of rigs) await d.resumed(s);
  assert.equal(d.asked.length, before);
});

test("partial clear on one device reaching only some stations converges without flip-flop", async () => {
  // Case 1: devA sees cleared st1 first while st2 is offline, then st2 comes back online
  {
    const [st1, st2] = [rig("w1/a", "Willow"), rig("w1/b", "Maple")];
    const devA = device([st1, st2], { w1: "me" });
    const devB = device([st1, st2], { w1: "me" });

    await devA.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
    await devB.read(st1);
    await devB.read(st2);
    assert.equal(devB.shown("me").gitName, "Lin");

    // st2 goes offline; devB clears -> only st1 is deleted so far
    devB.up.delete(st2.address);
    await devB.clearMine("me");
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.get("me")?.gitName, "Lin");

    // devA sees st1 empty while st2 is still offline -> adopts clear and owes st2
    devA.up.delete(st2.address);
    await devA.read(st1);
    assert.deepEqual([devA.shown("me").gitName, devA.shown("me").gitEmail], ["", ""]);
    assert.equal(st1.kept.size, 0);

    // st2 comes back online -> devA propagates DELETE instead of re-adopting Lin and pushing it back to st1
    await devA.resumed(st2);
    assert.equal(st2.kept.size, 0, "st2 must be cleared rather than resurrected");
    assert.equal(st1.kept.size, 0, "st1 must stay cleared");

    // devB also reaches st2 -> sees empty, finishes owed, zero flip-flop
    await devB.resumed(st2);
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.size, 0);

    // Subsequent reads / firstShows on both devices keep everything empty with no PUT/DELETE
    const aBefore = devA.asked.length;
    const bBefore = devB.asked.length;
    await devA.read(st1);
    await devA.read(st2);
    await devB.read(st1);
    await devB.read(st2);
    const writes = [...devA.asked.slice(aBefore), ...devB.asked.slice(bBefore)].filter((x) => !x.startsWith("GET "));
    assert.deepEqual(writes, [], "no PUT or DELETE flip-flop once every station is reached");
    assert.deepEqual([devA.shown("me").gitName, devB.shown("me").gitName], ["", ""]);
  }

  // Case 2: devA reads still-populated st2 BEFORE seeing cleared st1 -> still converges to empty without flip-flop
  {
    const [st1, st2] = [rig("w1/a", "Willow"), rig("w1/b", "Maple")];
    const devA = device([st1, st2], { w1: "me" });
    const devB = device([st1, st2], { w1: "me" });

    await devA.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
    await devB.read(st1);
    await devB.read(st2);

    devB.up.delete(st2.address);
    await devB.clearMine("me");
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.get("me")?.gitName, "Lin");

    // devA reads st2 first (still Lin), then reads st1 (empty) -> propagates clear to st2 immediately
    await devA.read(st2);
    await devA.read(st1);
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.size, 0);
    assert.deepEqual([devA.shown("me").gitName, devA.shown("me").gitEmail], ["", ""]);

    await devB.resumed(st2);
    assert.equal(st1.kept.size, 0);
    assert.equal(st2.kept.size, 0);
  }
});

test("batches workspace writes once per workspace and touches marks once on setMine across multiple stations", async () => {
  const [a, b, c] = [rig("w1/a", "Willow"), rig("w1/b", "Maple"), rig("w1/c", "Cedar")];
  const d = device([a, b, c], { w1: "me" });
  // Keep stations offline so we measure only #beginEdit's synchronous batching
  d.up.clear();
  let recomputes = 0;
  const view = computed(() => {
    recomputes += 1;
    return d.shown("me").gitName;
  });
  assert.equal(view.get(), "");
  recomputes = 0;
  d.resetPuts();

  await d.setMine("me", { gitName: "Batched", gitEmail: "batched@example.com" });
  assert.equal(d.puts(), 1, "one SQLite put per workspace regardless of station count");
  assert.equal(view.get(), "Batched");
  assert.equal(recomputes, 1, "accounts view recomputes once, not once per station");
});

test("transient sync error surfaces in shown().error and retry clears it and completes sync", async () => {
  const a = rig("w1/a", "Willow", { failOnce: "gateway timeout while reaching station" });
  const d = device([a], { w1: "me" });

  await d.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.equal(d.shown("me").error, "gateway timeout while reaching station");
  assert.equal(a.kept.size, 0);

  await d.retry("me");
  assert.equal(d.shown("me").error, "");
  assert.equal(a.kept.get("me")?.gitName, "Lin");
});

test("validates name, email (including Unicode whitespace), and empty inputs with clear messages", async () => {
  const a = rig("w1/a", "Willow");
  const d = device([a], { w1: "me" });

  const empty = await d.setMine("me", { gitName: "   ", gitEmail: "" });
  assert.equal(empty._tag, "Failure");
  assert.match(empty.failure.message, /请至少填写 Git 姓名或 Git 邮箱/);

  const badName = await d.setMine("me", { gitName: "a".repeat(257), gitEmail: "lin@example.com" });
  assert.equal(badName._tag, "Failure");
  assert.match(badName.failure.message, /256/);

  const newlineName = await d.setMine("me", { gitName: "Lin\nDev", gitEmail: "lin@example.com" });
  assert.equal(newlineName._tag, "Failure");
  assert.match(newlineName.failure.message, /单行/);

  const badEmailNbsp = await d.setMine("me", { gitName: "Lin", gitEmail: "lin\u00A0@example.com" });
  assert.equal(badEmailNbsp._tag, "Failure");
  assert.equal(badEmailNbsp.failure.message, "请填写 name@example.com 这样的邮箱");

  const badEmailFullwidth = await d.setMine("me", { gitName: "Lin", gitEmail: "lin@exam\u3000ple.com" });
  assert.equal(badEmailFullwidth._tag, "Failure");
  assert.equal(badEmailFullwidth.failure.message, "请填写 name@example.com 这样的邮箱");

  const trimmedOk = await d.setMine("me", { gitName: "\u3000Lin\u00A0", gitEmail: "\u00A0lin@example.com\u3000" });
  assert.equal(trimmedOk._tag, "Success");
  assert.deepEqual([d.shown("me").gitName, d.shown("me").gitEmail], ["Lin", "lin@example.com"]);
});
