import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { attachBrowserMic, micHook } from "../src/browser/mic.ts";
import type { Cdp, CdpEvent } from "../src/browser/cdp.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function pcm(...samples: number[]): Uint8Array {
  const b = new Uint8Array(samples.length * 2);
  const v = new DataView(b.buffer);
  samples.forEach((s, i) => v.setInt16(i * 2, s, true));
  return b;
}

function vmPage() {
  const context = createContext({ atob, btoa, Promise, JSON, Float32Array, Set, Array, Object, Reflect });
  const run = (code: string): any => runInContext(code, context);
  run(`globalThis.window = globalThis;
    window.listeners = {};
    window.addEventListener = (type, f) => { (listeners[type] ??= []).push(f); };
    window.removeEventListener = (type, f) => {
      const list = listeners[type];
      if (!list) return;
      const i = list.indexOf(f);
      if (i >= 0) list.splice(i, 1);
    };
    class MediaStreamTrack {
      constructor(kind) { this.kind = kind; this.readyState = "live"; this.ended = []; }
      stop() { this.readyState = "ended"; }
      addEventListener(type, f) { if (type === "ended") this.ended.push(f); }
    }
    window.MediaStreamTrack = MediaStreamTrack;
    class MediaStream {
      constructor(tracks) { this.tracks = tracks; }
      getAudioTracks() { return this.tracks.filter(t => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter(t => t.kind === "video"); }
      getTracks() { return this.tracks; }
      addTrack(t) { this.tracks.push(t); }
    }
    window.MediaStream = MediaStream;
    window.MediaDeviceInfo = class MediaDeviceInfo {};
    window.contexts = [];
    window.AudioContext = class {
      constructor(o) { this.sampleRate = o.sampleRate; this.state = "running"; contexts.push(this); }
      createScriptProcessor(size) {
        const node = { size, connected: [], connect(d) { this.connected.push(d); }, disconnect() { this.connected = []; } };
        this.node = node;
        return node;
      }
      createMediaStreamDestination() { return { stream: new MediaStream([new MediaStreamTrack("audio")]) }; }
      resume() { return Promise.resolve(); }
      close() { this.state = "closed"; return Promise.resolve(); }
    };
    window.navigator = { mediaDevices: {
      enumerateDevices: async () => [],
      getUserMedia: async (c) => new MediaStream(c.video ? [new MediaStreamTrack("video")] : [new MediaStreamTrack("audio")]),
    } };
    window.process = (n) => {
      const out = new Float32Array(n);
      contexts[0].node.onaudioprocess({ outputBuffer: { getChannelData: () => out } });
      return Array.from(out);
    };
  `);
  return { context, run };
}

test("delayed feedPcm16 from an older recording epoch does not leak into the next recording lifetime", async () => {
  const { context, run } = vmPage();
  const listeners = new Set<(e: CdpEvent) => void>();
  const pending = new Set<Promise<unknown>>();
  const session = "s1";
  let holdFeed: ReturnType<typeof deferred<void>> | null = null;
  const cdp: Cdp = {
    send(method, params: any = {}) {
      const p = (async () => {
        if (method === "Page.enable") return {};
        if (method === "Runtime.addBinding") {
          context[params.name] = (payload: string) => {
            for (const f of [...listeners]) f({ sessionId: session, method: "Runtime.bindingCalled", params: { name: params.name, payload, executionContextId: 1 } });
          };
          return {};
        }
        if (method === "Runtime.removeBinding") {
          delete context[params.name];
          return {};
        }
        if (method === "Page.addScriptToEvaluateOnNewDocument") return { identifier: "1" };
        if (method === "Page.removeScriptToEvaluateOnNewDocument") return {};
        if (method === "Runtime.evaluate") {
          if (holdFeed && String(params.expression).includes(".feed(")) {
            const gate = holdFeed;
            holdFeed = null;
            await gate.promise;
          }
          return { result: { value: run(params.expression) } };
        }
        throw new Error(`unexpected ${method}`);
      })();
      pending.add(p);
      void p.finally(() => pending.delete(p));
      return p;
    },
    on(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const settle = async () => {
    while (pending.size) await Promise.all([...pending]);
    await new Promise<void>((r) => setImmediate(r));
  };

  const mic = attachBrowserMic(cdp, session);
  await settle();

  // Start recording #1 (page epoch 1) and send a delayed feed for epoch 1.
  await run(`navigator.mediaDevices.getUserMedia({ audio: true }).then(s => window.s1 = s)`);
  await settle();
  assert.equal(mic.demand.active, true);
  holdFeed = deferred<void>();
  const delayed = holdFeed;
  mic.feedPcm16(pcm(16384, 16384));

  // End recording #1 and start recording #2 (page epoch 3) before delayed feed arrives.
  run(`s1.getAudioTracks()[0].stop()`);
  await run(`navigator.mediaDevices.getUserMedia({ audio: true }).then(s => window.s2 = s)`);

  // Now deliver the stale epoch-1 feed into the page.
  delayed.resolve();
  await settle();
  assert.deepEqual(run("process(2)"), [0, 0], "stale feed from epoch 1 must not play in recording #2");

  // Fresh audio fed in recording #2 plays normally.
  mic.feedPcm16(pcm(8192, -8192));
  await settle();
  assert.deepEqual(run("process(2)"), [0.25, -0.25]);
  mic.close();
  await settle();
});

test("attachBrowserMic tracks executionContextId, handles executionContextDestroyed, and rejects negative epochs", async () => {
  const listeners = new Set<(e: CdpEvent) => void>();
  const sent: { method: string; params: any }[] = [];
  let bindingName = "";
  const session = "s1";
  const cdp: Cdp = {
    send(method, params: any = {}) {
      sent.push({ method, params });
      if (method === "Runtime.addBinding") bindingName = params.name;
      if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "id-1" });
      return Promise.resolve({});
    },
    on(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const emit = (e: CdpEvent) => {
    for (const f of [...listeners]) f(e);
  };
  const said: { active: boolean; epoch: number }[] = [];
  const mic = attachBrowserMic(cdp, session, { onDemand: (d) => said.push(d) });
  await new Promise<void>((r) => setImmediate(r));
  const owner = bindingName.replace("__stillfailMic_", "");

  // Negative page epoch is ignored.
  emit({
    sessionId: session,
    method: "Runtime.bindingCalled",
    params: { name: bindingName, executionContextId: 7, payload: JSON.stringify({ owner, active: true, epoch: -1 }) },
  });
  assert.equal(mic.demand.active, false);

  // Context 7 starts recording at page epoch 5; feed targets contextId 7.
  emit({
    sessionId: session,
    method: "Runtime.bindingCalled",
    params: { name: bindingName, executionContextId: 7, payload: JSON.stringify({ owner, active: true, epoch: 5 }) },
  });
  assert.equal(mic.demand.active, true);
  mic.feedPcm16(pcm(1000));
  const feedCall = sent.find((c) => c.method === "Runtime.evaluate" && String(c.params.expression).includes(".feed("));
  assert.equal(feedCall?.params.contextId, 7, "feedPcm16 must target the active executionContextId");

  // Destroying an unrelated context does not clear demand; destroying context 7 does.
  emit({ sessionId: session, method: "Runtime.executionContextDestroyed", params: { executionContextId: 99 } });
  assert.equal(mic.demand.active, true);
  emit({ sessionId: session, method: "Runtime.executionContextDestroyed", params: { executionContextId: 7 } });
  assert.equal(mic.demand.active, false);

  // New context 8 starts at lower page epoch 1 (must not be dropped because context 7 reached epoch 5).
  emit({
    sessionId: session,
    method: "Runtime.bindingCalled",
    params: { name: bindingName, executionContextId: 8, payload: JSON.stringify({ owner, active: true, epoch: 1 }) },
  });
  assert.equal(mic.demand.active, true);

  // Stale inactive event from old context 7 must not kill context 8's active demand.
  emit({
    sessionId: session,
    method: "Runtime.bindingCalled",
    params: { name: bindingName, executionContextId: 7, payload: JSON.stringify({ owner, active: false, epoch: 6 }) },
  });
  assert.equal(mic.demand.active, true);

  // close() evaluates hook close in context 8 as well as default context.
  sent.length = 0;
  mic.close();
  assert.equal(mic.demand.active, false);
  assert.ok(
    sent.some((c) => c.method === "Runtime.evaluate" && c.params.contextId === 8 && String(c.params.expression).includes(".close")),
    "close() must target the active executionContextId",
  );
  assert.ok(said.length >= 4);
});

test("feedPcm16 does not wedge inFlight counter when cdp.send throws synchronously", async () => {
  const listeners = new Set<(e: CdpEvent) => void>();
  let bindingName = "";
  let failSync = false;
  let feedCalls = 0;
  const session = "s1";
  const cdp: Cdp = {
    send(method, params: any = {}) {
      if (method === "Runtime.addBinding") bindingName = params.name;
      if (method === "Runtime.evaluate" && String(params.expression).includes(".feed(")) {
        if (failSync) throw new Error("CDP closed");
        feedCalls++;
      }
      if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "id-1" });
      return Promise.resolve({});
    },
    on(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    closed: new Promise(() => {}),
    close() {},
  };
  const mic = attachBrowserMic(cdp, session);
  await new Promise<void>((r) => setImmediate(r));
  const owner = bindingName.replace("__stillfailMic_", "");
  for (const f of listeners) {
    f({
      sessionId: session,
      method: "Runtime.bindingCalled",
      params: { name: bindingName, executionContextId: 1, payload: JSON.stringify({ owner, active: true, epoch: 1 }) },
    });
  }
  failSync = true;
  for (let i = 0; i < 12; i++) assert.doesNotThrow(() => mic.feedPcm16(pcm(100)));
  failSync = false;
  mic.feedPcm16(pcm(200));
  assert.equal(feedCalls, 1, "feedPcm16 must recover after synchronous cdp.send throws");
  mic.close();
});

test("close() completes binding and script removal when Runtime.evaluate throws synchronously and tolerates throwing onDemand", async () => {
  const listeners = new Set<(e: CdpEvent) => void>();
  const methods: string[] = [];
  let bindingName = "";
  let failEvaluate = false;
  const session = "s1";
  const cdp: Cdp = {
    send(method, params: any = {}) {
      if (method === "Runtime.evaluate" && failEvaluate) throw new Error("socket closed");
      methods.push(method);
      if (method === "Runtime.addBinding") bindingName = params.name;
      if (method === "Page.addScriptToEvaluateOnNewDocument") return Promise.resolve({ identifier: "script-42" });
      return Promise.resolve({});
    },
    on(f) {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    closed: new Promise(() => {}),
    close() {},
  };
  let throwOnInactive = false;
  const mic = attachBrowserMic(cdp, session, {
    onDemand: (d) => {
      if (!d.active && throwOnInactive) throw new Error("listener boom");
    },
  });
  await new Promise<void>((r) => setImmediate(r));
  const owner = bindingName.replace("__stillfailMic_", "");
  for (const f of listeners) {
    f({
      sessionId: session,
      method: "Runtime.bindingCalled",
      params: { name: bindingName, executionContextId: 3, payload: JSON.stringify({ owner, active: true, epoch: 1 }) },
    });
  }
  methods.length = 0;
  failEvaluate = true;
  throwOnInactive = true;
  assert.doesNotThrow(() => mic.close());
  assert.equal(mic.demand.active, false);
  assert.ok(methods.includes("Runtime.removeBinding"), "close() must still call Runtime.removeBinding");
  assert.ok(methods.includes("Page.removeScriptToEvaluateOnNewDocument"), "close() must still remove the new-document script");
});

test("micHook close() removes window unload listeners and feed() returns 0 on malformed base64", async () => {
  const { run } = vmPage();
  run(micHook("cleanup"));
  await run(`navigator.mediaDevices.getUserMedia({ audio: true })`);
  assert.equal(run(`window.__stillfailMicHook_cleanup.feed("%%%bad%%%")`), 0);
  assert.equal(run(`window.listeners.pagehide.length`), 1);
  assert.equal(run(`window.listeners.beforeunload.length`), 1);
  run(`window.__stillfailMicHook_cleanup.close()`);
  assert.equal(run(`window.listeners.pagehide.length`), 0, "close() must remove pagehide listener");
  assert.equal(run(`window.listeners.beforeunload.length`), 0, "close() must remove beforeunload listener");
});

test("closing micHook while getUserMedia({audio, video}) awaits video does not resurrect AudioContext or demand", async () => {
  const { context, run } = vmPage();
  const videoGate = deferred<any>();
  const told: string[] = [];
  context.__stillfailMic_vidrace = (payload: string) => told.push(payload);
  context.__videoGate = videoGate.promise;
  run(`navigator.mediaDevices.getUserMedia = () => window.__videoGate;`);
  run(micHook("vidrace"));

  const req = run(`navigator.mediaDevices.getUserMedia({ audio: true, video: true })`);
  run(`window.__stillfailMicHook_vidrace.close()`);
  videoGate.resolve(run(`new MediaStream([new MediaStreamTrack("video")])`));
  await req;

  assert.equal(run(`window.contexts.length`), 0, "must not create AudioContext after hook closed");
  assert.equal(run(`window.__stillfailMicHook_vidrace.state().active`), false);
  assert.deepEqual(told, []);
});
