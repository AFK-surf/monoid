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

const clock = { now: 10_000 };

type Stored = { gitName: string | null; gitEmail: string | null; updatedAt: number };
type Rig = {
  address: string;
  name: string;
  kept: Map<string, Stored>;
  before?: boolean;
  readOnly?: boolean;
  failOnce?: string;
  failAlways?: string;
};

const rig = (address: string, name: string, more: Partial<Rig> = {}): Rig => ({
  address,
  name,
  kept: new Map(),
  ...more,
});

function device(rigs: Rig[], owners: Record<string, string>, accounts = [{ sub: "me", email: "lin@example.com", name: "Lin", picture: "" }]) {
  const records = new Map<string, unknown>();
  const up = new Set(rigs.map((s) => s.address));
  const queue: Effect.Effect<unknown, unknown>[] = [];
  const asked: string[] = [];
  const also: {
    read: (a: string) => Effect.Effect<void, CoreError>;
    event: (a: string, n: string, d: unknown) => void;
    resumed: (a: string) => Effect.Effect<void, CoreError>;
  }[] = [];

  const inner = {
    provider: { kind: "stillfail" },
    data: {
      record: (t: string, k: string) => records.get(`${t}:${k}`),
      put: (t: string, k: string, v: unknown) => void records.set(`${t}:${k}`, v),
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
            if (s.failAlways) return Effect.fail(new CoreError("http_502", s.failAlways, 502));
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
              updatedAt: clock.now++,
            };
            s.kept.set(sub, next);
            return Effect.succeed({ member: { email, ...next } });
          }),
      },
    },
    scheduler: { enqueue: (_l: string, _k: string, _p: number, e: Effect.Effect<unknown, unknown>) => void queue.push(e) },
    workspaces: { owner: (ws: string) => owners[ws] ?? null, owned: () => Object.entries(owners) },
    accounts: { list: () => accounts },
    host: { nowMs: () => clock.now++ },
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

test("set once reaches every station across all workspaces of the account, plus stations coming online or reconnecting without it", async () => {
  const [a, b, c, other] = [rig("w1/a", "Willow"), rig("w1/b", "Maple"), rig("w2/c", "Cedar"), rig("w3/d", "Other")];
  const d = device([a, b, c, other], { w1: "me", w2: "me", w3: "else" }, [
    { sub: "me", email: "lin@example.com", name: "Lin", picture: "" },
    { sub: "else", email: "else@example.com", name: "Else", picture: "" },
  ]);

  const reactiveName = computed(() => d.shown("me").gitName);
  assert.equal(reactiveName.get(), "");

  // Station b is offline when user saves
  d.up.delete("w1/b");
  const saved = await d.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });
  assert.equal(saved._tag, "Success");
  assert.equal(reactiveName.get(), "Lin");
  assert.deepEqual([d.shown("me").gitName, d.shown("me").gitEmail], ["Lin", "lin@example.com"]);
  assert.deepEqual([a.kept.get("me")?.gitName, c.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);
  assert.equal(b.kept.size, 0);
  assert.equal(other.kept.size, 0);

  // Station b comes online later -> gets it on resumed
  await d.resumed(b);
  assert.deepEqual([b.kept.get("me")?.gitName, b.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);

  // Station a loses its data and reconnects -> gets restored on resumed
  a.kept.clear();
  await d.resumed(a);
  assert.deepEqual([a.kept.get("me")?.gitName, a.kept.get("me")?.gitEmail], ["Lin", "lin@example.com"]);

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

  // Routine resume does not spam 404 on outdated station
  const beforeResume = d.asked.length;
  await d.resumed(old);
  assert.equal(d.asked.length, beforeResume);

  // Station upgrades and opens a fresh link (`read`) -> outdated clears and identity is written
  old.before = false;
  await d.read(old);
  assert.deepEqual(d.shown("me").outdated, []);
  assert.equal(old.kept.get("me")?.gitEmail, "lin@example.com");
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

test("second device adopts identity from station on read", async () => {
  const a = rig("w1/a", "Willow");
  const laptop = device([a], { w1: "me" });
  await laptop.setMine("me", { gitName: "Lin", gitEmail: "lin@example.com" });

  const phone = device([a], { w1: "me" });
  await phone.read(a);
  assert.deepEqual([phone.shown("me").gitName, phone.shown("me").gitEmail], ["Lin", "lin@example.com"]);
});
