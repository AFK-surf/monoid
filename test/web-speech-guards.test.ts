import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { levelOf, rmsOf, SpeechInput } from "../web/src/app/speech.ts";

function patchGlobals(t: TestContext, values: Record<string, unknown>) {
  for (const [key, value] of Object.entries(values)) {
    const saved = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    t.after(() => {
      if (saved) Object.defineProperty(globalThis, key, saved);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
}

test("rmsOf handles odd-length byte slices and levelOf clamps NaN to 0", () => {
  const odd = new Uint8Array([0, 0x40, 0xff]); // 1 complete int16 (16384 = 0.5) + 1 trailing byte
  assert.equal(rmsOf(odd), 0.5);
  assert.equal(rmsOf(new Uint8Array([0x7f])), 0);
  assert.equal(levelOf(Number.NaN), 0);
  assert.equal(levelOf(-1), 0);
});

test("tell accepts JSON primitive args such as null without throwing TypeError", (t) => {
  patchGlobals(t, {
    navigator: {},
    SpeechRecognition: undefined,
    webkitSpeechRecognition: undefined,
  });
  const said: Record<string, unknown>[] = [];
  const input = new SpeechInput((_c, json) => said.push(JSON.parse(json)));

  assert.equal(input.tell("speech.start", "null"), true);
  assert.deepEqual(said, [{ event: "error", code: "unavailable", message: "" }]);
  assert.equal(input.tell("speech.stop", "null"), true);
  assert.equal(input.tell("speech.start", "123"), true);
});

test("capabilities guards throwing navigator.mediaDevices and SpeechRecognition getters", (t) => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const savedStd = Object.getOwnPropertyDescriptor(globalThis, "SpeechRecognition");
  const savedWebkit = Object.getOwnPropertyDescriptor(globalThis, "webkitSpeechRecognition");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      get mediaDevices(): never {
        throw new Error("blocked");
      },
    },
  });
  Object.defineProperty(globalThis, "SpeechRecognition", {
    configurable: true,
    get(): never {
      throw new Error("blocked");
    },
  });
  Object.defineProperty(globalThis, "webkitSpeechRecognition", {
    configurable: true,
    value: undefined,
  });
  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, "navigator", savedNav);
    else Reflect.deleteProperty(globalThis, "navigator");
    if (savedStd) Object.defineProperty(globalThis, "SpeechRecognition", savedStd);
    else Reflect.deleteProperty(globalThis, "SpeechRecognition");
    if (savedWebkit) Object.defineProperty(globalThis, "webkitSpeechRecognition", savedWebkit);
    else Reflect.deleteProperty(globalThis, "webkitSpeechRecognition");
  });

  const input = new SpeechInput(() => undefined);
  assert.deepEqual(JSON.parse(input.capabilities()), { native: false, pcm: false, device: false });
});

test("pcm start handles synchronous getUserMedia throw, stops all late tracks, and disconnects audio nodes on stop", async (t) => {
  const said: Record<string, unknown>[] = [];
  let mode: "sync-throw" | "late-resolve" | "active" = "sync-throw";
  const deferred: { resolve?: (s: unknown) => void } = {};
  let disconnectedSource = 0;
  let disconnectedNode = 0;
  const node = {
    connect: (n: unknown) => n,
    disconnect: () => { disconnectedNode++; },
    onaudioprocess: null as unknown,
  };
  class FakeContext {
    state = "running";
    sampleRate = 16_000;
    destination = {};
    createMediaStreamSource() {
      return {
        connect: (n: unknown) => n,
        disconnect: () => { disconnectedSource++; },
      };
    }
    createScriptProcessor() {
      return node;
    }
    async close() {}
  }

  patchGlobals(t, {
    AudioContext: FakeContext,
    navigator: {
      mediaDevices: {
        getUserMedia() {
          if (mode === "sync-throw") throw { name: "NotAllowedError" };
          if (mode === "late-resolve") {
            return new Promise((resolve) => { deferred.resolve = resolve; });
          }
          return Promise.resolve({ getTracks: () => [{ stop() {} }] });
        },
      },
    },
  });

  const input = new SpeechInput((_c, json) => said.push(JSON.parse(json)));
  input.tell("speech.start", JSON.stringify({ mode: "pcm", locale: "" }));
  assert.deepEqual(said, [{ event: "error", code: "denied", message: "" }]);

  mode = "late-resolve";
  input.tell("speech.start", JSON.stringify({ mode: "pcm", locale: "" }));
  input.tell("speech.stop", JSON.stringify({ reason: "cancel" }));
  let secondLateTrackStopped = false;
  deferred.resolve!({
    getTracks: () => [
      { stop() { throw new Error("already ended"); } },
      { stop() { secondLateTrackStopped = true; } },
    ],
  });
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.equal(secondLateTrackStopped, true, "all late tracks must be stopped even if one throws");

  mode = "active";
  input.tell("speech.start", JSON.stringify({ mode: "pcm", locale: "" }));
  for (let i = 0; i < 6; i++) await Promise.resolve();
  assert.notEqual(node.onaudioprocess, null);
  input.tell("speech.stop", JSON.stringify({ reason: "cancel" }));
  assert.equal(node.onaudioprocess, null, "audio processor handler must be cleared on stop");
  assert.equal(disconnectedSource, 1, "media source node must be disconnected on stop");
  assert.equal(disconnectedNode, 1, "processor node must be disconnected on stop");
});

test("native dictation skips empty alternative slots in SpeechRecognitionResult without throwing", (t) => {
  const said: Record<string, unknown>[] = [];
  const holders: { rec?: { onresult: ((e: unknown) => void) | null } } = {};
  class FakeRecognition {
    continuous = false;
    interimResults = false;
    lang = "";
    onstart: (() => void) | null = null;
    onresult: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    constructor() { holders.rec = this; }
    start() {}
    stop() {}
    abort() {}
  }
  patchGlobals(t, {
    SpeechRecognition: FakeRecognition,
    webkitSpeechRecognition: undefined,
  });

  const input = new SpeechInput((_c, json) => said.push(JSON.parse(json)));
  input.tell("speech.start", JSON.stringify({ mode: "native", locale: "en-US" }));
  holders.rec!.onresult!({
    resultIndex: 0,
    results: [
      Object.assign([], { isFinal: true }),
      Object.assign([{ transcript: "hello" }], { isFinal: false }),
    ],
  });
  assert.deepEqual(said, [{ event: "partial", text: "hello" }]);
});
