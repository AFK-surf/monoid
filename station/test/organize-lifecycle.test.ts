// Organize folder-planning lifecycle (sessions/organize.ts, api/routes/projects.ts):
// per-attempt helper disposal before advancing candidates, whole/caller abort propagation,
// and timer/listener cleanup with zero unhandled rejections.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request } from "../src/api/request.ts";
import { routes as projectRoutes } from "../src/api/routes/projects.ts";
import type { OrganizeInput } from "../src/projects/organize.ts";
import { hubConfig } from "../src/sessions/config.ts";
import {
  ORGANIZE_HELPER_MS,
  ORGANIZE_TIMEOUT_MS,
  OrganizeError,
  planOrganize,
} from "../src/sessions/organize.ts";
import { settle } from "./hub-fakes.ts";

const WS = "ws-1";
const VIEWER = { sub: "u1", email: "a@example.com", name: "Alice", role: "member", workspace: WS, device: "d1", home: true };
const INPUT: OrganizeInput = {
  folders: [{ name: "Ops" }],
  chats: [{ station: "s1", thread: 1, title: "Deploy check" }],
};
const VALID_PLAN_JSON = JSON.stringify({
  newFolders: [],
  moves: [{ station: "s1", thread: 1, project: "Ops" }],
});

function manualClock() {
  let scheduled = 0;
  const timers = new Set<{ ms: number; fire: () => void }>();
  const after = (ms: number, f: () => void) => {
    scheduled++;
    const entry = { ms, fire: f };
    timers.add(entry);
    return () => {
      timers.delete(entry);
    };
  };
  const fire = (ms: number) => {
    let fired = 0;
    for (const entry of [...timers]) {
      if (entry.ms === ms) {
        timers.delete(entry);
        entry.fire();
        fired++;
      }
    }
    return fired;
  };
  const fireAll = () => {
    for (const entry of [...timers]) {
      timers.delete(entry);
      entry.fire();
    }
  };
  return { after, fire, fireAll, active: () => timers.size, scheduled: () => scheduled };
}

function makeFakeHub(opts: {
  decision?: { endpoint: string; model: string } | null;
  drivers?: Map<string, any>;
}) {
  const cfg = hubConfig(
    {
      profiles: [
        { id: "p-claude", runtime: "claude", home: "/tmp/organize-lifecycle-claude", models: ["claude-haiku-4-5"] },
        { id: "p-codex", runtime: "codex", home: "/tmp/organize-lifecycle-codex", models: ["gpt-5.3-codex-spark"] },
      ],
    },
    "/tmp/organize-lifecycle-data",
  );
  const byId = new Map(
    cfg.profiles.map((p) => [
      p.id,
      {
        ...p,
        spelling: (model: string) => p.models.find((m) => m.toLowerCase() === model.toLowerCase()) ?? null,
      },
    ]),
  );
  const row = {
    key: "chat:1",
    connect: "web",
    runtime: "claude",
    profile: "p-claude",
    model: "claude-haiku-4-5",
    workspace: "/tmp/organize-lifecycle-ws",
    cwd: "/tmp/organize-lifecycle-ws",
    ws: WS,
    archivedAt: null,
  };
  const drivers = opts.drivers ?? new Map();
  const decision = opts.decision ?? null;
  const hub: any = {
    station: () => "s1",
    homeWorkspace: () => WS,
    config: () => cfg,
    drivers,
    store: {
      threadSessions: (thread: number) => (thread === 1 ? [{ session: row.key }] : []),
      getSession: (key: string) => (key === row.key ? row : null),
      latestLiveSessions: () => [row],
    },
    accounts: {
      profile: (id: string) => byId.get(id),
      allows: () => true,
      healthOf: (id: string) => ({ check: { state: "ok", models: byId.get(id)?.models ?? [] } }),
      healthFor: () => ({ check: { state: "ok" }, hostUnreachable: false }),
      canRun: () => true,
    },
    firstDecisionModel: () => (decision ? decision.model : undefined),
    decisionTransport: () =>
      decision
        ? {
            provider: "chat_logprobs",
            endpoint: decision.endpoint,
            apiKey: "test-key",
            model: decision.model,
            sessionHeader: false,
            threshold: 0.85,
          }
        : undefined,
  };
  return hub;
}

function makeOrganizeRequest(path: string, signal?: AbortSignal): Request {
  return {
    method: "POST",
    path,
    query: [],
    headers: {},
    body: Buffer.from(JSON.stringify(INPUT), "utf8"),
    viewer: VIEWER,
    lang: "en",
    signal,
  } as unknown as Request;
}

test("planOrganize disposes a hung CLI helper on per-attempt timeout before opening the next candidate", async (t) => {
  const clock = manualClock();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  let disposed1 = 0;
  let disposed1BeforeOpen2 = -1;
  let prompt1Entered!: () => void;
  const waitPrompt1 = new Promise<void>((r) => (prompt1Entered = r));
  let releasePrompt1: (() => void) | undefined;

  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    releasePrompt1?.();
    clock.fireAll();
  });

  const drivers = new Map<string, any>([
    [
      "claude",
      {
        open: async () => ({
          busy: () => false,
          abort: async () => {},
          prompt: () => {
            prompt1Entered();
            return new Promise<void>((resolve) => {
              releasePrompt1 = resolve;
            });
          },
          dispose: async () => {
            disposed1++;
          },
        }),
      },
    ],
    [
      "codex",
      {
        open: async (_opts: unknown, events: (ev: any) => void) => {
          disposed1BeforeOpen2 = disposed1;
          return {
            busy: () => false,
            abort: async () => {},
            prompt: async () => {
              events({ type: "live", event: { kind: "start", step: "text", id: "t1" } });
              events({ type: "live", event: { kind: "delta", field: "text", id: "t1", text: VALID_PLAN_JSON } });
              events({ type: "turnEnded", outcome: { kind: "completed" } });
            },
            dispose: async () => {},
          };
        },
      },
    ],
  ]);

  const hub = makeFakeHub({ drivers });
  const running = planOrganize(hub, WS, VIEWER, INPUT, clock.after);
  await waitPrompt1;
  await settle();
  assert.equal(disposed1, 0);

  assert.equal(clock.fire(ORGANIZE_HELPER_MS), 1, "per-attempt helper timer must be armed");
  const plan = await running;
  assert.deepEqual(plan, { newFolders: [], moves: [{ station: "s1", thread: 1, project: "Ops" }] });
  assert.equal(disposed1, 1, "hung helper must be disposed on timeout instead of overwritten");
  assert.equal(disposed1BeforeOpen2, 1, "hung helper must be disposed before opening the next candidate");
  assert.equal(clock.active(), 0, "all timers must be cleared after completion");
  await settle();
  assert.deepEqual(unhandled, []);
});

test("planOrganize aborts an in-flight decision completion and skips CLI helpers when callerSignal aborts", async (t) => {
  const clock = manualClock();
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  let openCount = 0;

  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    for (const done of pending.splice(0)) done();
    clock.fireAll();
  });

  t.mock.method(globalThis, "fetch", (_url: string | URL | Request, init?: RequestInit) => {
    const sig = init?.signal;
    if (sig) signals.push(sig);
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => reject(new DOMException("aborted", "AbortError"));
      if (sig?.aborted) {
        fail();
        return;
      }
      sig?.addEventListener("abort", fail, { once: true });
      pending.push(() => {
        sig?.removeEventListener("abort", fail);
        fail();
      });
    });
  });

  const drivers = new Map<string, any>([
    ["claude", { open: async () => { openCount++; throw new Error("should not open"); } }],
  ]);
  const hub = makeFakeHub({
    decision: { endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "qwen-flash" },
    drivers,
  });

  const ac = new AbortController();
  let settledErr: unknown;
  let settled = false;
  const running = planOrganize(hub, WS, VIEWER, INPUT, clock.after, ac.signal).then(
    () => { settled = true; },
    (err: unknown) => { settled = true; settledErr = err; },
  );
  await settle();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);

  ac.abort();
  await settle(5);
  assert.equal(signals[0]!.aborted, true, "caller abort must propagate to the decision fetch signal");
  assert.equal(settled, true, "caller abort must settle planOrganize promptly");
  await running;
  assert.ok(settledErr instanceof OrganizeError && settledErr.status === 502);
  assert.equal(openCount, 0, "fallback CLI helpers must not start after caller abort");
  assert.equal(clock.active(), 0, "all timers must be cleared after caller abort");
  assert.deepEqual(unhandled, []);
});

test("planOrganize skips all fetches, helpers, and timers when callerSignal is already aborted", async (t) => {
  const clock = manualClock();
  let fetchCalls = 0;
  let openCount = 0;
  t.mock.method(globalThis, "fetch", () => {
    fetchCalls++;
    return Promise.reject(new Error("should not fetch"));
  });
  t.after(() => clock.fireAll());

  const drivers = new Map<string, any>([
    ["claude", { open: async () => { openCount++; throw new Error("should not open"); } }],
  ]);
  const hub = makeFakeHub({
    decision: { endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "qwen-flash" },
    drivers,
  });

  await assert.rejects(
    () => planOrganize(hub, WS, VIEWER, INPUT, clock.after, AbortSignal.abort()),
    (err: unknown) => err instanceof OrganizeError && err.status === 502,
  );
  assert.equal(fetchCalls, 0, "pre-aborted callerSignal must not invoke fetch");
  assert.equal(openCount, 0, "pre-aborted callerSignal must not open CLI helpers");
  assert.equal(clock.scheduled(), 0, "pre-aborted callerSignal must not arm deadline timers");
});

test("planOrganize disposes an active hung CLI helper immediately when callerSignal aborts", async (t) => {
  const clock = manualClock();
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  let disposed = 0;
  let promptEntered!: () => void;
  const waitPrompt = new Promise<void>((r) => (promptEntered = r));
  let releasePrompt: (() => void) | undefined;

  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    releasePrompt?.();
    clock.fireAll();
  });

  const drivers = new Map<string, any>([
    [
      "claude",
      {
        open: async () => ({
          busy: () => false,
          abort: async () => {},
          prompt: () => {
            promptEntered();
            return new Promise<void>((resolve) => {
              releasePrompt = resolve;
            });
          },
          dispose: async () => {
            disposed++;
          },
        }),
      },
    ],
  ]);
  const hub = makeFakeHub({ drivers });

  const ac = new AbortController();
  let settled = false;
  let settledErr: unknown;
  const running = planOrganize(hub, WS, VIEWER, INPUT, clock.after, ac.signal).then(
    () => { settled = true; },
    (err: unknown) => { settled = true; settledErr = err; },
  );
  await waitPrompt;
  await settle();
  assert.equal(disposed, 0);

  ac.abort();
  await settle(5);
  assert.equal(settled, true, "caller abort must settle planOrganize promptly");
  await running;
  assert.ok(settledErr instanceof OrganizeError && settledErr.status === 502);
  assert.equal(disposed, 1, "active hung helper must be disposed on caller abort");
  assert.equal(clock.active(), 0);
  assert.deepEqual(unhandled, []);
});

test("planOrganize whole-timeout aborts decision completion and skips fallback CLI helpers", async (t) => {
  const clock = manualClock();
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  let openCount = 0;

  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
    for (const done of pending.splice(0)) done();
    clock.fireAll();
  });

  t.mock.method(globalThis, "fetch", (_url: string | URL | Request, init?: RequestInit) => {
    const sig = init?.signal;
    if (sig) signals.push(sig);
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => reject(new DOMException("aborted", "AbortError"));
      if (sig?.aborted) {
        fail();
        return;
      }
      sig?.addEventListener("abort", fail, { once: true });
      pending.push(() => {
        sig?.removeEventListener("abort", fail);
        fail();
      });
    });
  });

  const drivers = new Map<string, any>([
    ["claude", { open: async () => { openCount++; throw new Error("should not open"); } }],
  ]);
  const hub = makeFakeHub({
    decision: { endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "qwen-flash" },
    drivers,
  });

  const running = planOrganize(hub, WS, VIEWER, INPUT, clock.after);
  await settle();
  assert.equal(signals.length, 1);

  assert.equal(clock.fire(ORGANIZE_TIMEOUT_MS), 1);
  await assert.rejects(() => running, (err: unknown) => err instanceof OrganizeError && err.status === 502);
  assert.equal(signals[0]!.aborted, true);
  assert.equal(openCount, 0);
  assert.equal(clock.active(), 0);
  await settle();
  assert.deepEqual(unhandled, []);
});

test("POST /projects/organize-plan and /folders/organize-plan forward request signal abort to planOrganize", async (t) => {
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  let openCount = 0;

  t.after(() => {
    for (const done of pending.splice(0)) done();
  });

  t.mock.method(globalThis, "fetch", (_url: string | URL | Request, init?: RequestInit) => {
    const sig = init?.signal;
    if (sig) signals.push(sig);
    return new Promise<Response>((_resolve, reject) => {
      const fail = () => reject(new DOMException("aborted", "AbortError"));
      if (sig?.aborted) {
        fail();
        return;
      }
      sig?.addEventListener("abort", fail, { once: true });
      pending.push(() => {
        sig?.removeEventListener("abort", fail);
        fail();
      });
    });
  });

  const drivers = new Map<string, any>([
    ["claude", { open: async () => { openCount++; throw new Error("should not open"); } }],
  ]);
  const hub = makeFakeHub({
    decision: { endpoint: "http://127.0.0.1:9/v1/chat/completions", model: "qwen-flash" },
    drivers,
  });
  const routes = projectRoutes({ store: hub.store, agents: { hub } } as any);
  const route = routes.find((r) => r.method === "POST" && r.pattern.test("/projects/organize-plan"))!;
  assert.ok(route);

  for (const path of ["/projects/organize-plan", "/folders/organize-plan"]) {
    const before = signals.length;
    const ac = new AbortController();
    let answer: any;
    let settled = false;
    const running = route.handle(makeOrganizeRequest(path, ac.signal), []).then((res) => {
      settled = true;
      answer = res;
    });
    await settle();
    assert.equal(signals.length, before + 1);

    ac.abort();
    await settle(5);
    assert.equal(signals[before]!.aborted, true, `${path} must forward r.signal abort to the decision fetch`);
    assert.equal(settled, true, `${path} must settle promptly on request abort`);
    await running;
    assert.equal(answer.status, 502);
    assert.deepEqual(JSON.parse(answer.body).errorCode, { key: "station.refused.project.organizeFailed" });
  }
  assert.equal(openCount, 0, "fallback CLI helpers must not start after request abort");
});
