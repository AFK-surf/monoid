import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { SpeechInput } from "../web/src/app/speech.ts";

// The web's voice input (`web/src/app/speech.ts`) on a stood-in browser: a microphone whose audio context begins
// suspended is resumed before it says it started, and the page says it runs no plugin on this device.

test("a suspended audio context is resumed before the microphone is said started; no plugin on this device", async () => {
  const said: string[] = [];
  const steps: string[] = [];
  const track = { stop: () => steps.push("stop") };
  const stream = { getTracks: () => [track] };
  const node = { connect: (n: unknown) => n, onaudioprocess: null as unknown };
  class FakeContext {
    state = "suspended";
    sampleRate = 48_000;
    destination = {};
    createMediaStreamSource() {
      return { connect: (n: unknown) => n };
    }
    createScriptProcessor() {
      return node;
    }
    async resume() {
      steps.push("resume");
      this.state = "running";
    }
    async close() {
      steps.push("close");
    }
  }
  const g = globalThis as Record<string, unknown>;
  const was = { navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"), AudioContext: g.AudioContext };
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices: { getUserMedia: async () => stream } }, configurable: true });
  g.AudioContext = FakeContext;
  try {
    const input = new SpeechInput((_channel, json) => {
      said.push(json);
      if (json.includes("started")) steps.push("started");
    });
    assert.equal(JSON.parse(input.capabilities()).device, false);
    assert.equal(input.tell("speech.start", JSON.stringify({ mode: "pcm", locale: "" })), true);
    for (let i = 0; i < 10; i++) await Promise.resolve();
    assert.deepEqual(steps.slice(0, 2), ["resume", "started"], steps.join(","));
    assert.ok(said.some((s) => JSON.parse(s).event === "started"));
    input.tell("speech.stop", JSON.stringify({ reason: "cancel" }));
  } finally {
    if (was.navigator) Object.defineProperty(globalThis, "navigator", was.navigator);
    else delete g.navigator;
    g.AudioContext = was.AudioContext;
  }
});

function dictation(t: TestContext) {
  const said: Record<string, unknown>[] = [];
  let rec!: FakeRecognition;
  class FakeRecognition {
    continuous = false;
    interimResults = false;
    lang = "";
    onstart: (() => void) | null = null;
    onresult: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    constructor() {
      rec = this;
    }
    start() {}
    stopped = false;
    stop() {
      this.stopped = true;
    }
    abort() {}
  }
  const res = (t: string, isFinal: boolean) => Object.assign([{ transcript: t }], { isFinal });
  const g = globalThis as Record<string, unknown>;
  const was = g.webkitSpeechRecognition;
  g.webkitSpeechRecognition = FakeRecognition;
  t.after(() => {
    g.webkitSpeechRecognition = was;
  });
  const input = new SpeechInput((_c, json) => said.push(JSON.parse(json)));
  input.tell("speech.start", JSON.stringify({ mode: "native", locale: "en-US" }));
  return { input, rec, res, said };
}

test("the browser's dictation says what it heard once, its results counted from the first again (Safari's resultIndex at 0)", (t) => {
  const { input, rec, res, said } = dictation(t);
  // (the first final, then the same list again from index 0 with a guess after it)
  rec.onresult!({ resultIndex: 0, results: [res("hello", true)] });
  rec.onresult!({ resultIndex: 0, results: [res("hello", true), res(" wor", false)] });
  rec.onresult!({ resultIndex: 0, results: [res("hello", true), res(" world", true)] });
  input.tell("speech.stop", JSON.stringify({ reason: "commit" }));
  assert.ok(rec.stopped);
  rec.onend!();
  const partials = said.filter((s) => s.event === "partial").map((s) => s.text);
  assert.deepEqual(partials, ["hello", "hello wor", "hello world"]);
  assert.deepEqual(said.filter((s) => s.event === "final").map((s) => s.text), ["hello world"], "said once, never twice");
});

test("committing browser dictation keeps the last words when only the first phrase settled", (t) => {
  const { input, rec, res, said } = dictation(t);
  rec.onresult!({ resultIndex: 0, results: [res("send it", true)] });
  rec.onresult!({ resultIndex: 1, results: [res("send it", true), res(" tomorrow", false)] });
  input.tell("speech.stop", JSON.stringify({ reason: "commit" }));
  rec.onend!();
  // speech_heard takes the preview on ended. A final of just "send it" would clear it.
  assert.deepEqual(said.slice(1), [{ event: "partial", text: "send it tomorrow" }, { event: "ended" }]);
});

test("the browser can still withdraw the last words between stop and end", (t) => {
  const { input, rec, res, said } = dictation(t);
  rec.onresult!({ resultIndex: 0, results: [res("send it", true), res(" tomorrow", false)] });
  input.tell("speech.stop", JSON.stringify({ reason: "commit" }));
  rec.onresult!({ resultIndex: 1, results: [res("send it", true)] });
  rec.onend!();
  assert.deepEqual(said.slice(1), [{ event: "partial", text: "send it" }, { event: "final", text: "send it" }, { event: "ended" }]);
});
