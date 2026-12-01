import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const headerPath = path.resolve(here, "../src/host/web_audio_hook.h");

function loadHookSource() {
  const src = fs.readFileSync(headerPath, "utf8");
  const idx = src.indexOf("#define MB_WEB_AUDIO_HOOK_JS");
  assert.ok(idx >= 0, "MB_WEB_AUDIO_HOOK_JS macro must exist");
  const body = src.slice(idx);
  const parts = [...body.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  assert.ok(parts.length > 0, "macro must contain string literals");
  return parts.join("");
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(n = 8) {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

function makeEnv(token = "tok-secret-1") {
  const hook = loadHookSource();
  const pending = [];

  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.closed = false;
      this.suspendCalls = 0;
      this.resumeCalls = 0;
    }
    suspend() {
      this.suspendCalls++;
      const d = deferred();
      pending.push({
        op: "suspend",
        ctx: this,
        finish: () => {
          if (this.state !== "closed") this.state = "suspended";
          d.resolve();
        },
      });
      return d.promise;
    }
    resume() {
      this.resumeCalls++;
      const d = deferred();
      pending.push({
        op: "resume",
        ctx: this,
        finish: () => {
          if (this.state !== "closed") this.state = "running";
          d.resolve();
        },
      });
      return d.promise;
    }
    close() {
      this.state = "closed";
      this.closed = true;
      return Promise.resolve();
    }
  }

  class FakeMedia {
    constructor() {
      this.paused = true;
      this.muted = false;
      this.playCalls = 0;
    }
    play() {
      this.paused = false;
      this.playCalls++;
      return Promise.resolve();
    }
    pause() {
      this.paused = true;
    }
  }

  const domMedia = [];
  const win = {
    AudioContext: FakeAudioContext,
    webkitAudioContext: FakeAudioContext,
    frames: [],
  };
  const sandbox = {
    window: win,
    HTMLMediaElement: FakeMedia,
    document: { querySelectorAll: () => domMedia },
    Promise,
    Set,
    Map,
    WeakSet,
    WeakMap,
    WeakRef,
    Proxy,
    Reflect,
    Object,
  };
  vm.runInNewContext(`${hook}(${JSON.stringify(token)});`, sandbox);
  return { win, token, pending, FakeMedia, domMedia };
}

test("webkitAudioContext alias stays identical to AudioContext", () => {
  const { win } = makeEnv();
  assert.equal(win.AudioContext, win.webkitAudioContext);
});

test("rejects page calls without the host token and does not expose originals or leak token via window.frames", async () => {
  const { win, token, pending, FakeMedia } = makeEnv("host-only-token");
  assert.equal(win.AudioContext.prototype.resume.__mbui, undefined);
  assert.equal(win.AudioContext.prototype.suspend.__mbui, undefined);
  assert.equal(FakeMedia.prototype.play.__mbui, undefined);
  assert.equal(FakeMedia.prototype.pause.__mbui, undefined);

  // Page attempts to steal token by overwriting window.frames.
  let stolen = null;
  win.frames = [{ __mbuiAudio: (_m, t) => { stolen = t; } }];

  const ac = new win.AudioContext();
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  assert.equal(stolen, null, "replacing window.frames must not leak the host token");
  assert.equal(pending.length, 1);
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");

  // Page attempts to resume without knowing the token.
  win.__mbuiAudio("resume");
  win.__mbuiAudio("resume", "wrong");
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");
  assert.equal(pending.length, 0);

  // Host resumes with the valid token.
  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "running");
});

test("rapid hide -> show does not leave AudioContext suspended", async () => {
  const { win, token, pending } = makeEnv();
  const ac = new win.AudioContext();

  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(ac.state, "running");

  // Show arrives while suspend() is still in flight.
  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1, "resume waits behind in-flight suspend");

  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(pending.length, 1, "queued resume runs after suspend settles");
  assert.equal(pending[0].op, "resume");

  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "running");
});

test("rapid hide -> show -> hide while resume is in flight ends suspended and still resumes later", async () => {
  const { win, token, pending } = makeEnv();
  const ac = new win.AudioContext();

  // First hide completes -> state is suspended.
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");

  // Show starts an async resume (state is still 'suspended' while in flight).
  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "resume");
  assert.equal(ac.state, "suspended");

  // Second hide arrives BEFORE resume() settles.
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();

  // In-flight resume settles -> queued suspend must run right after.
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(pending.length, 1, "second hide queued a suspend behind in-flight resume");
  assert.equal(pending[0].op, "suspend");
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");

  // Next show must still resume the context (it remained in H).
  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "resume");
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "running");
});

test("page resume() stays synchronous in user gesture and is caught by a subsequent hide", async () => {
  const { win, token, pending } = makeEnv();
  const ac = new win.AudioContext();
  ac.state = "suspended";

  // Page calls resume() while visible -> invokes native resume synchronously.
  const p = ac.resume();
  assert.equal(pending.length, 1, "resume runs synchronously when queue is empty");
  assert.equal(pending[0].op, "resume");

  // Host hides while page resume() is still pending.
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();

  pending.shift().finish();
  await p;
  await flushMicrotasks();
  assert.equal(pending.length, 1, "host suspend runs immediately after page resume settles");
  assert.equal(pending[0].op, "suspend");
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");
});

test("detached new Audio() and user-paused media behave correctly across suspend, resume, and close", async () => {
  const { win, token, FakeMedia } = makeEnv();
  const ac = new win.AudioContext();
  const audio = new FakeMedia();

  win.__mbuiAudio("suspend", token);
  await audio.play();
  assert.equal(audio.paused, true);
  assert.equal(audio.playCalls, 0);

  win.__mbuiAudio("resume", token);
  assert.equal(audio.paused, false);
  assert.equal(audio.playCalls, 1);

  // Explicit user pause while hidden must not auto-resume.
  win.__mbuiAudio("suspend", token);
  assert.equal(audio.paused, true);
  audio.pause();
  win.__mbuiAudio("resume", token);
  assert.equal(audio.paused, true);

  // Close permanently stops audio and blocks future playback.
  await audio.play();
  assert.equal(audio.paused, false);
  win.__mbuiAudio("close", token);
  assert.equal(audio.paused, true);
  assert.equal(audio.muted, true);
  assert.equal(ac.closed, true);

  await audio.play();
  assert.equal(audio.paused, true);
});

test("AudioContext subclass suspends and resumes without deadlocking the per-context queue", async () => {
  const { win, token, pending } = makeEnv();
  class SubAudioContext extends win.AudioContext {
    suspend() {
      return super.suspend();
    }
    resume() {
      return super.resume();
    }
  }
  const ac = new SubAudioContext();

  // Hide -> suspend settles.
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "suspend");
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");

  // Show -> resume settles (would deadlock if rawRes fell back to wrapped c.resume).
  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "resume");
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "running");

  // Rapid hide -> show -> hide on subclass also converges cleanly.
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  pending.shift().finish();
  await flushMicrotasks();
  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "resume");
  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].op, "suspend");
  pending.shift().finish();
  await flushMicrotasks();
  assert.equal(ac.state, "suspended");
});

test("detached prototype AudioContext fails open instead of deadlocking", async () => {
  const { win, token, pending } = makeEnv();
  const ac = new win.AudioContext();
  Object.setPrototypeOf(ac, null);

  win.__mbuiAudio("suspend", token);
  await flushMicrotasks();
  assert.equal(pending.length, 0);

  win.__mbuiAudio("resume", token);
  await flushMicrotasks();
  assert.equal(pending.length, 0);
});
