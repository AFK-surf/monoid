import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import { noteOperatorOnce, resetNotedForTests } from "../src/admin-noted.ts";
import type { ChangelogFix } from "../src/changelog.ts";
import type { Env } from "../src/env.ts";

type AdminIsolateBundle = {
  FIXES_HELD_S: number;
  changelogFixesNow: (env: Env) => Promise<ChangelogFix[]>;
  forgetChangelogFixes: () => void;
  clock: { now: () => number };
};

let bundlePromise: Promise<AdminIsolateBundle> | undefined;

async function loadAdminIsolateBundle(): Promise<AdminIsolateBundle> {
  if (bundlePromise) return bundlePromise;
  bundlePromise = (async () => {
    const cloudSrc = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
    const cfStubPlugin: esbuild.Plugin = {
      name: "cf-stubs",
      setup(build) {
        build.onResolve({ filter: /^cloudflare:/ }, (args) => ({
          path: args.path,
          namespace: "cf-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "cf-stub" }, (args) => {
          if (args.path === "cloudflare:workers") {
            return {
              loader: "js",
              contents: `export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }`,
            };
          }
          return {
            loader: "js",
            contents: `export const connect = () => { throw new Error("cloudflare:sockets stub"); };`,
          };
        });
      },
    };
    const built = await esbuild.build({
      stdin: {
        contents: `
          export { FIXES_HELD_S, changelogFixesNow, forgetChangelogFixes } from "./admin-isolate.ts";
          export { clock } from "./auth.ts";
        `,
        resolveDir: cloudSrc,
        loader: "ts",
      },
      bundle: true,
      write: false,
      platform: "node",
      format: "esm",
      plugins: [cfStubPlugin],
    });
    const code = built.outputFiles[0]!.text;
    const url = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
    return (await import(url)) as AdminIsolateBundle;
  })();
  return bundlePromise;
}

function fakeReleases(entries: { version: number; fixes: number[]; parts: ("cloud" | "station")[] }[]) {
  return {
    get: async (key: string) => {
      if (key !== "changelog.json") return null;
      const body = JSON.stringify(
        entries.map((e) => ({ version: e.version, commit: "a".repeat(40), at: 1_900_000_000, text: ["fix"], fixes: e.fixes, parts: e.parts })),
      );
      return { body };
    },
  };
}

test("changelogFixesNow invalidates on backward clock jumps, honors shorter TTL, and drops expired cache on fallback", async () => {
  const { FIXES_HELD_S, changelogFixesNow, forgetChangelogFixes, clock } = await loadAdminIsolateBundle();
  const origNow = clock.now;
  const origError = console.error;
  let now = 1_900_000_100_000;
  clock.now = () => now;
  console.error = () => {};
  forgetChangelogFixes();
  try {
    let statusCalls = 0;
    let failStatus = false;
    let nextFix: ChangelogFix = { number: 1, version: 100, parts: ["cloud"] };
    const makeEnv = (ttl: string): Env => ({
      CHANGELOG_CACHE_SECONDS: ttl,
      SERVICE_STATUS: {
        getByName: () => ({
          changelogFixes: async () => {
            statusCalls += 1;
            if (failStatus) throw new Error("status unavailable");
            return [nextFix];
          },
        }),
      },
      RELEASES: fakeReleases([{ version: 99, fixes: [99], parts: ["cloud"] }]),
    }) as unknown as Env;

    // Initial call populates cache.
    assert.deepEqual(await changelogFixesNow(makeEnv("30")), [nextFix]);
    assert.equal(statusCalls, 1);

    // Within TTL: hits cache.
    now += 10_000;
    assert.deepEqual(await changelogFixesNow(makeEnv("30")), [nextFix]);
    assert.equal(statusCalls, 1);

    // Shorter TTL (5 s < 10 s elapsed): must refresh instead of serving stale 30 s cache.
    nextFix = { number: 2, version: 101, parts: ["cloud"] };
    assert.deepEqual(await changelogFixesNow(makeEnv("5")), [nextFix]);
    assert.equal(statusCalls, 2);

    // Backward clock jump below cached timestamp: must refresh instead of extending cache TTL.
    const cachedAt = now;
    now = cachedAt - 5_000;
    nextFix = { number: 3, version: 102, parts: ["cloud"] };
    assert.deepEqual(await changelogFixesNow(makeEnv("30")), [nextFix]);
    assert.equal(statusCalls, 3);

    // Expire cache, fail ServiceStatus (fallback to R2), then step clock back into the old window:
    // expired fixesHeld must stay cleared rather than resurrecting stale fixes.
    const priorCachedAt = now;
    now += FIXES_HELD_S * 1000 + 1;
    failStatus = true;
    assert.deepEqual(await changelogFixesNow(makeEnv("30")), [{ number: 99, version: 99, parts: ["cloud"] }]);
    assert.equal(statusCalls, 4);

    failStatus = false;
    nextFix = { number: 4, version: 103, parts: ["cloud"] };
    now = priorCachedAt + 1_000;
    assert.deepEqual(await changelogFixesNow(makeEnv("30")), [nextFix]);
    assert.equal(statusCalls, 5);
  } finally {
    forgetChangelogFixes();
    clock.now = origNow;
    console.error = origError;
  }
});

test("changelogFixesNow falls back to R2 when SERVICE_STATUS throws synchronously", async () => {
  const { changelogFixesNow, forgetChangelogFixes } = await loadAdminIsolateBundle();
  const origError = console.error;
  console.error = () => {};
  forgetChangelogFixes();
  try {
    const fallback = fakeReleases([{ version: 200, fixes: [42], parts: ["station"] }]);
    const syncGetByNameEnv = {
      CHANGELOG_CACHE_SECONDS: "30",
      SERVICE_STATUS: {
        getByName: () => {
          throw new Error("sync getByName failure");
        },
      },
      RELEASES: fallback,
    } as unknown as Env;

    const p1 = changelogFixesNow(syncGetByNameEnv);
    assert.deepEqual(await p1, [{ number: 42, version: 200, parts: ["station"] }]);

    let syncCalls = 0;
    const syncRpcEnv = {
      CHANGELOG_CACHE_SECONDS: "30",
      SERVICE_STATUS: {
        getByName: () => ({
          changelogFixes: () => {
            syncCalls += 1;
            throw new Error("sync changelogFixes failure");
          },
        }),
      },
      RELEASES: fallback,
    } as unknown as Env;

    const p2 = changelogFixesNow(syncRpcEnv);
    assert.deepEqual(await p2, [{ number: 42, version: 200, parts: ["station"] }]);
    assert.equal(syncCalls, 1);

    // Fallback result must not be cached, so the next call retries ServiceStatus.
    await changelogFixesNow(syncRpcEnv);
    assert.equal(syncCalls, 2);
  } finally {
    forgetChangelogFixes();
    console.error = origError;
  }
});

test("noteOperatorOnce rejects asynchronously on sync throws and isolates in-flight notes across resets", async () => {
  const now = 1_900_000_000_000;
  const clockFn = () => now;
  resetNotedForTests();
  try {
    // Synchronous throw from note() returns a rejected Promise rather than throwing synchronously.
    let syncThrown = false;
    let returned: Promise<void> | null = null;
    try {
      returned = noteOperatorOnce("op1", "op1@example.test", () => {
        throw new Error("sync note failure");
      }, clockFn);
    } catch {
      syncThrown = true;
    }
    assert.equal(syncThrown, false);
    assert.ok(returned instanceof Promise);
    await assert.rejects(() => returned!, /sync note failure/);

    // Subsequent call after sync failure succeeds normally.
    let okCalls = 0;
    await noteOperatorOnce("op1", "op1@example.test", async () => { okCalls += 1; }, clockFn);
    assert.equal(okCalls, 1);

    // Reset while an old note is still in flight: resolving the old note must neither populate `noted`
    // nor evict a newer in-flight `noting` entry for the same operator.
    resetNotedForTests();
    let resolveOld!: () => void;
    const oldDone = new Promise<void>((r) => { resolveOld = r; });
    const pOld = noteOperatorOnce("op2", "op2@example.test", () => oldDone, clockFn);

    resetNotedForTests();
    let newCalls = 0;
    let resolveNew!: () => void;
    const newDone = new Promise<void>((r) => { resolveNew = r; });
    const pNew1 = noteOperatorOnce("op2", "op2@example.test", () => {
      newCalls += 1;
      return newDone;
    }, clockFn);

    // Finish the pre-reset promise while pNew1 is still pending.
    resolveOld();
    await pOld;

    // A concurrent post-reset call must still coalesce onto pNew1 instead of launching a duplicate note.
    const pNew2 = noteOperatorOnce("op2", "op2@example.test", () => {
      newCalls += 1;
      return newDone;
    }, clockFn);
    resolveNew();
    await Promise.all([pNew1, pNew2]);
    assert.equal(newCalls, 1);

    // Also verify a pre-reset promise completing when no new promise is active does not poison `noted`.
    resetNotedForTests();
    let resolveOld2!: () => void;
    const oldDone2 = new Promise<void>((r) => { resolveOld2 = r; });
    const pOld2 = noteOperatorOnce("op3", "op3@example.test", () => oldDone2, clockFn);
    resetNotedForTests();
    resolveOld2();
    await pOld2;

    let afterResetCalls = 0;
    await noteOperatorOnce("op3", "op3@example.test", async () => { afterResetCalls += 1; }, clockFn);
    assert.equal(afterResetCalls, 1);
  } finally {
    resetNotedForTests();
  }
});
