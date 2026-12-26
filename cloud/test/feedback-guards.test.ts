import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";
import * as esbuild from "esbuild";
import { nowSeconds } from "../src/auth.ts";
import type { Env } from "../src/env.ts";
import type { FeedbackInput } from "../src/feedback.ts";

type FeedbackModule = typeof import("../src/feedback.ts");

let feedbackModulePromise: Promise<FeedbackModule> | null = null;
function loadFeedback(): Promise<FeedbackModule> {
  if (!feedbackModulePromise) {
    feedbackModulePromise = (async () => {
      const entry = fileURLToPath(new URL("../src/feedback.ts", import.meta.url));
      const built = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "node",
        write: false,
        plugins: [
          {
            name: "stub-cloudflare",
            setup(build) {
              build.onResolve({ filter: /^cloudflare:/ }, (args) => ({ path: args.path, namespace: "cf-stub" }));
              build.onLoad({ filter: /.*/, namespace: "cf-stub" }, () => ({
                contents: "export class DurableObject {}",
                loader: "js",
              }));
            },
          },
        ],
      });
      const code = built.outputFiles[0]!.text;
      return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`) as Promise<FeedbackModule>;
    })();
  }
  return feedbackModulePromise;
}

function makeMockEnv() {
  const reports: FeedbackInput[] = [];
  const replies: Array<{ station: string; number: number; text: string; session: string | null }> = [];
  const env = {
    PUBLIC_ORIGIN: "https://app.still.fail",
    DIRECTORY: {
      getByName() {
        return {
          async addFeedback(input: FeedbackInput) {
            reports.push(input);
            return { id: `fb_${reports.length}`, number: reports.length, duplicate: false };
          },
          async reporterReply(station: string, number: number, text: string, session: string | null) {
            replies.push({ station, number, text, session });
            return { id: `rep_${replies.length}` };
          },
          async isStation() {
            return true;
          },
        };
      },
    },
    STATIONS: {
      getByName() {
        return {
          async isStation() {
            return true;
          },
        };
      },
    },
  } as unknown as Env;
  return { env, reports, replies };
}

const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

test("receiveFeedback() accepts case-insensitive and whitespace-padded application/json Content-Type", async () => {
  const { receiveFeedback } = await loadFeedback();
  const { env, reports } = makeMockEnv();
  const payload = JSON.stringify({ key: "k-ct", title: "Title", body: "Body" });

  for (const ct of ["Application/JSON; charset=utf-8", "  application/json ; charset=utf-8"]) {
    const res = await receiveFeedback(
      new Request("https://app.still.fail/v1/feedback", {
        method: "POST",
        headers: { "content-type": ct },
        body: payload,
      }),
      env,
      "acc_1",
    );
    assert.equal(res.status, 201, `content-type=${ct}`);
  }
  assert.equal(reports.length, 2);

  const bad = await receiveFeedback(
    new Request("https://app.still.fail/v1/feedback", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: payload,
    }),
    env,
    "acc_1",
  );
  assert.equal(bad.status, 400);
});

test("receiveFeedback() and receiveReply() return 400 for missing bodies and 413 for oversized bodies", async () => {
  const { receiveFeedback, receiveReply } = await loadFeedback();
  const { env } = makeMockEnv();

  const emptyFeedback = await receiveFeedback(
    new Request("https://app.still.fail/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
    }),
    env,
    "acc_1",
  );
  assert.equal(emptyFeedback.status, 400);
  assert.deepEqual(await emptyFeedback.json(), { error: "invalid_request" });

  const bigFeedback = await receiveFeedback(
    new Request("https://app.still.fail/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "x".repeat(128 * 1024 + 1),
    }),
    env,
    "acc_1",
  );
  assert.equal(bigFeedback.status, 413);
  assert.deepEqual(await bigFeedback.json(), { error: "too_large" });

  const emptyReply = await receiveReply(
    new Request("https://app.still.fail/v1/feedback/reply", { method: "POST" }),
    env,
  );
  assert.equal(emptyReply.status, 400);
  assert.deepEqual(await emptyReply.json(), { error: "invalid_request" });

  const bigReply = await receiveReply(
    new Request("https://app.still.fail/v1/feedback/reply", {
      method: "POST",
      body: "x".repeat(64 * 1024 + 1),
    }),
    env,
  );
  assert.equal(bigReply.status, 413);
  assert.deepEqual(await bigReply.json(), { error: "too_large" });
});

test("receiveFeedback() preserves UTF-16 surrogate pairs and trims boundary spaces on truncated fields", async () => {
  const { FEEDBACK_LIMITS, receiveFeedback } = await loadFeedback();
  const { env, reports } = makeMockEnv();
  const res = await receiveFeedback(
    new Request("https://app.still.fail/v1/feedback", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        key: "k-surrogate",
        title: `${"a".repeat(FEEDBACK_LIMITS.title - 1)}😀`,
        body: `${"b".repeat(FEEDBACK_LIMITS.body - 1)}🚀`,
        reporter: `${"r".repeat(FEEDBACK_LIMITS.reporter - 1)}   tail`,
      }),
    }),
    env,
    "acc_1",
  );
  assert.equal(res.status, 201);
  assert.equal(reports.length, 1);
  const saved = reports[0]!;
  assert.equal(saved.title, "a".repeat(FEEDBACK_LIMITS.title - 1));
  assert.equal(/[\ud800-\udfff]/.test(saved.title), false);
  assert.equal(saved.body, "b".repeat(FEEDBACK_LIMITS.body - 1));
  assert.equal(/[\ud800-\udfff]/.test(saved.body), false);
  assert.equal(saved.reporter, "r".repeat(FEEDBACK_LIMITS.reporter - 1));
});

test("receiveFeedback() normalizes x-stillfail-channel and area case and whitespace", async () => {
  const { receiveFeedback } = await loadFeedback();
  const { env, reports } = makeMockEnv();
  const res = await receiveFeedback(
    new Request("https://app.still.fail/v1/feedback", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stillfail-channel": "  BETA  ",
      },
      body: JSON.stringify({
        key: "k-norm",
        title: "Beta bug",
        body: "Details",
        area: "  Station  ",
      }),
    }),
    env,
    "acc_1",
  );
  assert.equal(res.status, 201);
  assert.equal(reports[0]!.channel, "beta");
  assert.equal(reports[0]!.area, "station");
});

test("receiveReply() preserves UTF-16 surrogate pairs and trims boundary spaces on text and session", async () => {
  const { FEEDBACK_LIMITS, receiveReply } = await loadFeedback();
  const { env, replies } = makeMockEnv();
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const station = hex((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const body = JSON.stringify({
    number: 7,
    text: `${"x".repeat(FEEDBACK_LIMITS.reply - 1)}🎉`,
    session: `${"s".repeat(FEEDBACK_LIMITS.session - 1)}   tail`,
  });
  const ts = nowSeconds();
  const digest = hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)));
  const message = `stillfail-station-feedback-reply-v1:https://app.still.fail:${station}:${ts}:${digest}`;
  const sig = hex(await crypto.subtle.sign("Ed25519", pair.privateKey, new TextEncoder().encode(message)));

  const res = await receiveReply(
    new Request("https://app.still.fail/v1/feedback/reply", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-stillfail-station": station,
        "x-stillfail-ts": String(ts),
        "x-stillfail-signature": sig,
      },
      body,
    }),
    env,
  );
  assert.equal(res.status, 201);
  assert.equal(replies.length, 1);
  assert.equal(replies[0]!.text, "x".repeat(FEEDBACK_LIMITS.reply - 1));
  assert.equal(/[\ud800-\udfff]/.test(replies[0]!.text), false);
  assert.equal(replies[0]!.session, "s".repeat(FEEDBACK_LIMITS.session - 1));
});
