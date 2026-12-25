import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Outcome, Plan, Scheduler } from "../src/move/scheduler.ts";
import { MoveAsks, type MoveAsksDeps } from "../src/tools/move.ts";
import { settle } from "./hub-fakes.ts";

const WS = "ws-1";
const HERE = "a".repeat(64);
const PEER = "b".repeat(64);

const emptyPlan = (): Plan => ({
  ws: WS,
  to: PEER,
  modules: [{ id: "accounts", needs: [] }, { id: "chats", needs: [] }],
  items: [{ module: "accounts", id: "acc-1", label: "Claude Max", state: "here", needs: [], wouldStop: [] }],
});

const emptyOutcome = (): Outcome => ({
  done: [],
  refused: [],
  stopped: [],
  resumed: [],
  failed: null,
  failures: [],
  returned: [],
  lent: [],
});

function makeDeps(
  data: string,
  overrides: {
    move?: Scheduler["move"];
    back?: Scheduler["back"];
    plan?: Scheduler["plan"];
    notify?: (session: string, text: string) => void;
    soon?: MoveAsksDeps["soon"];
  } = {},
) {
  let seq = 0;
  const posted: { session: string; text: string; card: any; at: { thread: number; n: number; ts: string } }[] = [];
  const notices: { session: string; text: string }[] = [];
  const scheduler = {
    plan: overrides.plan ?? (async () => emptyPlan()),
    planShown: overrides.plan ?? (async () => emptyPlan()),
    move: overrides.move ?? (async () => emptyOutcome()),
    back: overrides.back ?? (async () => emptyOutcome()),
    stopped: () => [],
    pauseTurn: () => null,
    resumeTurn: () => null,
    stopTurn: () => false,
  } as unknown as Scheduler;
  const deps: MoveAsksDeps = {
    data,
    scheduler,
    here: () => HERE,
    wsOf: () => WS,
    roster: () => [
      { id: HERE, name: "here" },
      { id: PEER, name: "peer" },
    ],
    cards: {
      post: async (session, text, card) => {
        const n = ++seq;
        const at = { thread: 1, n, ts: `ts-${n}` };
        posted.push({ session, text, card, at });
        return { thread: at.thread, ts: at.ts };
      },
    },
    notify: overrides.notify ?? ((session, text) => { notices.push({ session, text }); }),
    soon: overrides.soon,
  };
  return { deps, posted, notices };
}

test("chosen() save failure never triggers unhandledRejection and removes orphaned .tmp files", async () => {
  const dir = mkdtempSync(join(tmpdir(), "move-asks-fail-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const { deps, posted } = makeDeps(dir);
    const asks = new MoveAsks(deps);
    await asks.tool("s1", { action: "move", to: "peer", all: true });
    await asks.tool("s2", { action: "move", to: "peer", module: "accounts", item: "acc-1" });
    assert.equal(posted.length, 2);

    // Block asks.json with a directory so writeFile(tmp) succeeds and rename(tmp, asks.json) fails with EISDIR.
    const asksPath = join(dir, "move", "asks.json");
    rmSync(asksPath, { force: true });
    mkdirSync(asksPath);

    asks.chosen({ email: "owner@example.test" }, posted[0]!.card, "Decline", posted[0]!.at, "decline");
    asks.chosen({ email: "owner@example.test" }, posted[1]!.card, "Confirm", posted[1]!.at, "confirm");
    await asks.settle();
    await settle();

    assert.deepEqual(unhandled, [], "disk write failure inside chosen() must not cause unhandledRejection");
    const leftovers = readdirSync(join(dir, "move")).filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "failed rename must clean up temporary asks.json.*.tmp files");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("settle() waits for chosen() persistence so asks.json reflects the updated state immediately", async () => {
  const dir = mkdtempSync(join(tmpdir(), "move-asks-settle-"));
  try {
    const { deps, posted } = makeDeps(dir);
    const asks = new MoveAsks(deps);
    await asks.tool("s1", { action: "move", to: "peer", all: true });
    assert.equal(posted.length, 1);

    asks.chosen({ email: "owner@example.test" }, posted[0]!.card, "Decline", posted[0]!.at, "decline");
    await asks.settle();

    const saved = JSON.parse(readFileSync(join(dir, "move", "asks.json"), "utf8")) as { id: string; state: string }[];
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.state, "declined", "settle() must wait until chosen()'s #save() finishes writing asks.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("concurrent confirmed moves are all tracked by settle() instead of overwriting #running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "move-asks-concurrent-"));
  try {
    const run1 = Promise.withResolvers<Outcome>();
    const run2 = Promise.withResolvers<Outcome>();
    let calls = 0;
    const { deps, posted, notices } = makeDeps(dir, {
      move: async () => (++calls === 1 ? run1.promise : run2.promise),
    });
    const asks = new MoveAsks(deps);
    await asks.tool("s1", { action: "move", to: "peer", module: "accounts", item: "acc-1" });
    await asks.tool("s2", { action: "move", to: "peer", module: "accounts", item: "acc-1" });
    assert.equal(posted.length, 2);

    asks.chosen({ email: "owner@example.test" }, posted[0]!.card, "Confirm", posted[0]!.at, "confirm");
    asks.chosen({ email: "owner@example.test" }, posted[1]!.card, "Confirm", posted[1]!.at, "confirm");

    // Finish the second move first while the first move is still running.
    run2.resolve(emptyOutcome());
    let settled = false;
    const waiting = asks.settle().then(() => { settled = true; });
    await settle();
    assert.equal(settled, false, "settle() must stay pending while the first confirmed move is still running");

    run1.resolve(emptyOutcome());
    await waiting;
    assert.equal(settled, true);
    assert.equal(notices.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("throwing notify() in chosen() and #soon() does not cause unhandledRejection", async () => {
  const dir = mkdtempSync(join(tmpdir(), "move-asks-notify-err-"));
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  try {
    const slowPlan = Promise.withResolvers<Plan>();
    const { deps, posted } = makeDeps(dir, {
      plan: () => slowPlan.promise,
      soon: async () => null,
      notify: () => { throw new Error("chat gone"); },
    });
    const asks = new MoveAsks(deps);

    // Start a slow plan through #soon() whose completion triggers notify().
    const underWay = await asks.tool("s-soon", { action: "plan", to: "peer" });
    assert.equal(underWay.underWay, true);
    slowPlan.resolve(emptyPlan());

    // Confirm a card whose move completion triggers notify().
    const planNow = emptyPlan();
    const { deps: deps2, posted: posted2 } = makeDeps(dir, {
      plan: async () => planNow,
      notify: () => { throw new Error("chat gone"); },
    });
    const asks2 = new MoveAsks(deps2);
    await asks2.tool("s-card", { action: "move", to: "peer", all: true });
    asks2.chosen({ email: "owner@example.test" }, posted2[0]!.card, "Confirm", posted2[0]!.at, "confirm");

    await Promise.all([asks.settle(), asks2.settle()]);
    await settle();
    assert.equal(posted.length, 0);
    assert.deepEqual(unhandled, [], "a throwing notify callback must not cause unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("non-array JSON in asks.json falls back cleanly to an empty list", async () => {
  for (const corrupt of ["null", "{}"]) {
    const dir = mkdtempSync(join(tmpdir(), "move-asks-corrupt-"));
    try {
      mkdirSync(join(dir, "move"), { recursive: true });
      writeFileSync(join(dir, "move", "asks.json"), corrupt);
      const { deps, posted } = makeDeps(dir);
      const asks = new MoveAsks(deps);

      const refused = asks.may({ role: "owner", workspace: WS, email: "owner@example.test" }, { move: { ask: "m_1" } }, { thread: 1, n: 1, ts: "ts-1" });
      assert.equal(typeof refused, "string");

      const out = await asks.tool("s1", { action: "move", to: "peer", all: true });
      assert.equal(out.card, "posted");
      assert.equal(posted.length, 1);

      const saved = JSON.parse(readFileSync(join(dir, "move", "asks.json"), "utf8"));
      assert.ok(Array.isArray(saved) && saved.length === 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
