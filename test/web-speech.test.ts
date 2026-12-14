import assert from "node:assert/strict";
import test from "node:test";
import { SpeechInput } from "../web/src/mbui/speech.ts";

// The web's voice input (`web/src/mbui/speech.ts`) on a stood-in browser: a microphone whose audio context begins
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

test("the browser's dictation says what it heard once, its results counted from the first again (Safari's resultIndex at 0)", () => {
  const said: Record<string, unknown>[] = [];
  let rec: { onresult: ((e: unknown) => void) | null; onend: (() => void) | null } | null = null;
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
    stop() {
      this.onend?.();
    }
    abort() {}
  }
  const res = (t: string, isFinal: boolean) => Object.assign([{ transcript: t }], { isFinal });
  const g = globalThis as Record<string, unknown>;
  const was = g.webkitSpeechRecognition;
  g.webkitSpeechRecognition = FakeRecognition;
  try {
    const input = new SpeechInput((_c, json) => said.push(JSON.parse(json)));
    input.tell("speech.start", JSON.stringify({ mode: "native", locale: "en-US" }));
    // (the first final, then the same list again from index 0 with a guess after it)
    rec!.onresult!({ resultIndex: 0, results: [res("hello", true)] });
    rec!.onresult!({ resultIndex: 0, results: [res("hello", true), res(" wor", false)] });
    rec!.onresult!({ resultIndex: 0, results: [res("hello", true), res(" world", true)] });
    input.tell("speech.stop", JSON.stringify({ reason: "commit" }));
    const partials = said.filter((s) => s.event === "partial").map((s) => s.text);
    assert.deepEqual(partials, ["hello", "hello wor", "hello world"]);
    assert.deepEqual(said.filter((s) => s.event === "final").map((s) => s.text), ["hello world"], "said once, never twice");
  } finally {
    g.webkitSpeechRecognition = was;
  }
});
