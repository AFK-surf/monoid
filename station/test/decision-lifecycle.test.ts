// Decision transport lifecycle (sessions/decision.ts, model-tiers.ts, visibility.ts):
// non-2xx response bodies are cancelled, bounded waits abort in-flight HTTP requests, and
// profileFilesRead refreshes a Codex profile home created after an earlier missing read.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { hubConfig } from "../src/sessions/config.ts";
import {
  completionQuestion,
  decide,
  decideMany,
  discover,
  fingerprint,
  profileFilesRead,
  supportsDecision,
  type DecisionConfig,
} from "../src/sessions/decision.ts";
import { askOf, chooseTier, TIER_DECISION_MS, TIER_QUESTION, tierQuestion } from "../src/sessions/model-tiers.ts";
import { chooseNew } from "../src/sessions/visibility.ts";
import { settle, testClock } from "./hub-fakes.ts";

function trackedErrorResponse(status: number): { response: Response; cancelled: () => number } {
  let count = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new TextEncoder().encode('{"error":"upstream failed"}'));
    },
    cancel() {
      count++;
    },
  });
  return {
    response: new Response(stream, { status, headers: { "content-type": "application/json" } }),
    cancelled: () => count,
  };
}

const jevConfig: DecisionConfig = {
  provider: "jev",
  endpoint: "http://127.0.0.1:9/systemone",
  model: "jev-latest",
  apiKey: "test-key",
  sessionHeader: false,
  threshold: 0.85,
};

const chatConfig: DecisionConfig = {
  provider: "chat_logprobs",
  endpoint: "http://127.0.0.1:9/chat/completions",
  model: "qwen-flash",
  apiKey: "test-key",
  sessionHeader: false,
  threshold: 0.85,
};

test("decide cancels the unread response body when the provider answers non-2xx", async (t) => {
  const tracked = trackedErrorResponse(500);
  t.mock.method(globalThis, "fetch", async () => tracked.response);
  await assert.rejects(
    () => decide(jevConfig, completionQuestion(), { user: "2+2?" }),
    /decision provider HTTP 500/,
  );
  assert.equal(tracked.cancelled(), 1, "non-2xx response body must be cancelled");
});

test("discover cancels the unread /models response body when the model list answers non-2xx", async (t) => {
  const tracked = trackedErrorResponse(503);
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    asked.push(String(url));
    return tracked.response;
  });
  const dir = mkdtempSync(join(tmpdir(), "stillfail-decision-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = hubConfig(
    {
      profiles: [
        {
          id: "env-codex",
          runtime: "codex",
          home: join(dir, "home"),
          access: { kind: "env" },
          env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" },
        },
      ],
    },
    dir,
  ).profiles[0]!;
  const cap = await discover(profile, { state: "unknown", models: null });
  assert.equal(cap.state, "unavailable");
  assert.equal(cap.reason, "none_verified");
  assert.deepEqual(asked, ["http://127.0.0.1:9/v1/models"]);
  assert.equal(tracked.cancelled(), 1, "non-2xx /models response body must be cancelled");
});

test("decide and decideMany skip fetch when pre-aborted and forward caller aborts in flight", async (t) => {
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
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

  const pre = AbortSignal.abort();
  await assert.rejects(
    () => decide(jevConfig, completionQuestion(), { user: "hi" }, 12_000, pre),
    /decision request failed or timed out/,
  );
  assert.equal(signals.length, 0, "pre-aborted signal must not start a network request");

  const ac = new AbortController();
  const running = decideMany(chatConfig, [[TIER_QUESTION, tierQuestion()]], { message: "hi" }, 12_000, ac.signal);
  await settle();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);
  ac.abort();
  assert.equal(signals[0]!.aborted, true, "caller abort must propagate to the fetch signal");
  await assert.rejects(() => running, /decision request failed or timed out/);
});

test("discover aborts in-flight probes at the 25 s bound and does not probe remaining models or mutate verified", async (t) => {
  const time = testClock();
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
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

  const dir = mkdtempSync(join(tmpdir(), "stillfail-decision-discover-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = hubConfig(
    {
      profiles: [
        {
          id: "api",
          home: join(dir, "home"),
          access: { kind: "api-provider", provider: "custom", endpoint: "http://127.0.0.1:9/v1", key: "k" },
        },
      ],
    },
    dir,
  ).profiles[0]!;

  const running = discover(profile, { state: "unknown", models: ["qwen-flash", "deepseek-flash", "gpt-mini"] }, time.clock);
  await time.begun(1);
  await settle();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);

  await time.adjust(25_000);
  const cap = await running;
  assert.equal(cap.state, "unavailable");
  assert.equal(cap.reason, "none_verified");
  assert.equal(signals[0]!.aborted, true, "discover timeout must abort the in-flight probe request");
  await settle();
  assert.equal(signals.length, 1, "remaining candidate models must not be probed after timeout");
  assert.deepEqual(unhandled, []);
});

test("discover ignores a late probe completion that resolves after the 25 s bound", async (t) => {
  const time = testClock();
  let calls = 0;
  let resolveLate: ((res: Response) => void) | undefined;
  t.mock.method(globalThis, "fetch", () => {
    calls++;
    return new Promise<Response>((resolve) => {
      resolveLate = resolve;
    });
  });
  const dir = mkdtempSync(join(tmpdir(), "stillfail-decision-late-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = hubConfig(
    {
      profiles: [
        {
          id: "api",
          home: join(dir, "home"),
          access: { kind: "api-provider", provider: "custom", endpoint: "http://127.0.0.1:9/v1", key: "k" },
        },
      ],
    },
    dir,
  ).profiles[0]!;

  const running = discover(profile, { state: "unknown", models: ["qwen-flash", "deepseek-flash"] }, time.clock);
  await time.begun(1);
  await settle();
  await time.adjust(25_000);
  const cap = await running;
  assert.equal(cap.state, "unavailable");
  assert.equal(calls, 1);

  resolveLate?.(
    new Response(
      JSON.stringify({
        choices: [{ logprobs: { content: [{ top_logprobs: [{ token: "B", logprob: Math.log(0.99) }] }] } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  );
  await settle();
  assert.equal(calls, 1, "a late response after timeout must not start probing the next model");
});

test("chooseTier with askOf aborts the in-flight decision request when TIER_DECISION_MS expires", async (t) => {
  const time = testClock();
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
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

  const running = chooseTier("design a new subsystem", askOf(jevConfig), time.clock);
  await time.begun(1);
  await settle();
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);

  await time.adjust(TIER_DECISION_MS);
  const choice = await running;
  assert.deepEqual(choice, { tier: "medium", decided: false, why: "timed out" });
  assert.equal(signals[0]!.aborted, true, "chooseTier timeout must abort the in-flight HTTP request");
  await settle();
  assert.deepEqual(unhandled, []);
});

test("chooseNew with askOf aborts all parallel chat_logprobs requests when TIER_DECISION_MS expires", async (t) => {
  const time = testClock();
  const signals: AbortSignal[] = [];
  const pending: (() => void)[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (err: unknown) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  t.after(() => {
    process.off("unhandledRejection", onUnhandled);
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

  const running = chooseNew("nightly report", { tier: true, visibility: "auto" }, askOf(chatConfig), time.clock);
  await time.begun(1);
  await settle();
  assert.equal(signals.length, 2, "chat_logprobs asks tier and listed in parallel");
  assert.deepEqual(signals.map((s) => s.aborted), [false, false]);

  await time.adjust(TIER_DECISION_MS);
  const choice = await running;
  assert.deepEqual(choice, {
    tier: { tier: "medium", decided: false, why: "timed out" },
    hidden: false,
    listed: { decided: false, why: "timed out" },
  });
  assert.deepEqual(signals.map((s) => s.aborted), [true, true], "chooseNew timeout must abort every parallel request");
  await settle();
  assert.deepEqual(unhandled, []);
});

test("profileFilesRead refreshes cached null entries once a Codex profile home is created later", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "stillfail-decision-home-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "codex-late-home");
  const profile = hubConfig(
    {
      profiles: [{ id: "cx-late", runtime: "codex", home, access: { kind: "subscription" } }],
    },
    dir,
  ).profiles[0]!;

  await profileFilesRead(profile);
  assert.equal(supportsDecision(profile), false, "missing home has no Codex API key yet");
  const before = fingerprint(profile);

  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "sk-late-created" }));

  await profileFilesRead(profile);
  assert.equal(supportsDecision(profile), true, "profileFilesRead must reload auth.json once the home exists");
  assert.notEqual(fingerprint(profile), before, "fingerprint must reflect the newly discovered Codex API key");
});
