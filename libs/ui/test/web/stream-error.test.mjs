// Regression tests for WebCodecs VideoDecoder error handling, lazy keyframe restart,
// broken-event coalescing, and O(1) event queue draining in web/host.js.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../web/host.js', import.meta.url), 'utf8');
const AVCC = [1, 0x64, 0x00, 0x2a];
const tick = () => new Promise(resolve => setImmediate(resolve));
const mkFrame = (w = 16, h = 16) => ({
  width: w, height: h, displayWidth: w, displayHeight: h, closed: 0,
  close() { this.closed++; },
});

function errorBrowser({ onConfigure, onDecode } = {}) {
  const element = () => ({
    style: {}, listeners: new Map(),
    addEventListener(name, f) { this.listeners.set(name, [...(this.listeners.get(name) || []), f]); },
    dispatch(name, e = {}) { for (const f of this.listeners.get(name) || []) f(e); },
  });
  const decoders = [];
  let frameRequests = 0;
  const gl = new Proxy({}, { get: (_, name) => {
    if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
    if (name === 'getExtension') return () => ({ loseContext() {}, restoreContext() {} });
    if (name === 'isContextLost') return () => false;
    return () => ({});
  } });
  const canvas = { ...element(), width: 0, height: 0, getContext: () => gl,
    getBoundingClientRect: () => ({ width: 200, height: 200, left: 0, top: 0 }) };
  const ime = element();
  const document = { createElement: () => ({ ...element(), getContext: () => ({}) }),
    getElementById: id => id === 'c' ? canvas : ime, addEventListener() {} };
  class VideoDecoder {
    static isConfigSupported() { return Promise.resolve({ supported: true }); }
    constructor({ output, error }) {
      this.output = output;
      this.error = error;
      this.state = 'unconfigured';
      this.configured = 0;
      this.closed = 0;
      decoders.push(this);
    }
    configure(config) {
      this.configured++;
      this.state = 'configured';
      if (onConfigure) onConfigure(this, config);
    }
    decode(chunk) {
      if (onDecode) onDecode(this, chunk);
    }
    close() {
      this.closed++;
      this.state = 'closed';
    }
  }
  class EncodedVideoChunk { constructor(fields) { Object.assign(this, fields); } }
  const win = {
    ...element(), document, navigator: { platform: 'MacIntel' }, location: { search: '' }, URLSearchParams,
    Intl, Blob, VideoDecoder, EncodedVideoChunk, createImageBitmap: async () => null,
    devicePixelRatio: 1, performance: { now: () => 0 },
    requestAnimationFrame() { frameRequests++; return frameRequests; },
    cancelAnimationFrame() {},
    console: { warn() {}, log() {}, error() {} },
  };
  win.window = win;
  vm.runInNewContext(source, win, { filename: 'host.js' });
  const host = win.__mbhost;
  host.run('test', () => {}, () => {}, () => {}, () => {}, () => {});
  const drainEvents = (id) => {
    const out = [];
    for (let e = host.streamNext(id); e; e = host.streamNext(id)) out.push(e);
    return out;
  };
  return { host, decoders, drainEvents, getFrameRequests: () => frameRequests };
}

test('async configure() error does not loop and stops retrying after 3 consecutive 0-output failures until new config', async () => {
  let failConfigure = true;
  const b = errorBrowser({
    onConfigure(dec) {
      if (failConfigure) {
        setImmediate(() => {
          if (dec.state !== 'closed') {
            dec.state = 'closed';
            dec.error(new Error('EncodingError: configure failed'));
          }
        });
      }
    },
    onDecode(dec, chunk) {
      if (failConfigure) return;
      const f = mkFrame();
      f.timestamp = chunk.timestamp;
      dec.output(f);
    },
  });
  await tick();
  const id = b.host.streamOpen();
  b.host.streamH264(id, AVCC, 16, 16);
  // Wait several event-loop turns: previously this spun infinitely creating decoders and pushing 'b'.
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(b.decoders.length, 1, 'error() must not eagerly recreate a failing decoder');
  assert.deepEqual(b.drainEvents(id), ['b'], 'exactly one broken signal emitted');

  // Keyframe 1 -> 2nd consecutive 0-output failure -> emits 'b'.
  b.host.streamFrame(id, [1], true, 100);
  await tick();
  assert.equal(b.decoders.length, 2);
  assert.deepEqual(b.drainEvents(id), ['d 100', 'b']);

  // Keyframe 2 -> 3rd consecutive 0-output failure -> marks configBad, stops requesting keyframes.
  b.host.streamFrame(id, [1], true, 200);
  await tick();
  assert.equal(b.decoders.length, 3);
  assert.deepEqual(b.drainEvents(id), ['d 200']);

  // Further keyframes on the same bad config must drop cleanly without creating any new decoder.
  b.host.streamFrame(id, [1], true, 300);
  b.host.streamFrame(id, [1], true, 400);
  await tick();
  assert.equal(b.decoders.length, 3, 'configBad must suppress further decoder creations');
  assert.deepEqual(b.drainEvents(id), ['d 300', 'd 400']);

  // A fresh H.264 config clears configBad and resumes normal decoding.
  failConfigure = false;
  b.host.streamH264(id, AVCC, 32, 32);
  assert.equal(b.decoders.length, 4);
  b.host.streamFrame(id, [1], true, 500);
  assert.deepEqual(b.drainEvents(id), ['f 500 16 16']);
  b.host.streamClose(id);
});

test('idle decoder reclamation stays quiet while paused and recovers lazily on the next keyframe', async () => {
  const b = errorBrowser({
    onDecode(dec, chunk) {
      const f = mkFrame();
      f.timestamp = chunk.timestamp;
      dec.output(f);
    },
  });
  await tick();
  const id = b.host.streamOpen();
  b.host.streamH264(id, AVCC, 16, 16);
  b.host.streamFrame(id, [1], true, 1000);
  assert.deepEqual(b.drainEvents(id), ['f 1000 16 16']);

  // Simulate Chrome reclaiming the idle VideoDecoder while the screen is paused/covered.
  const first = b.decoders[0];
  first.state = 'closed';
  first.error(new Error('QuotaExceededError: decoder reclaimed'));
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(b.decoders.length, 1, 'idle reclamation must not allocate a replacement decoder');
  assert.deepEqual(b.drainEvents(id), ['b']);

  // Delta frame before recovery keyframe is dropped cleanly without creating a decoder.
  b.host.streamFrame(id, [1], false, 2000);
  assert.equal(b.decoders.length, 1);
  assert.deepEqual(b.drainEvents(id), ['d 2000']);

  // Next keyframe lazily recreates the decoder and decodes immediately.
  b.host.streamFrame(id, [1], true, 3000);
  assert.equal(b.decoders.length, 2);
  assert.deepEqual(b.drainEvents(id), ['f 3000 16 16']);
  b.host.streamClose(id);
});

test('synchronous decode() failure recovers on keyframe and resets failStreak after successful output', async () => {
  let throwNext = false;
  const b = errorBrowser({
    onDecode(dec, chunk) {
      if (throwNext) {
        throwNext = false;
        throw new Error('corrupt chunk');
      }
      const f = mkFrame();
      f.timestamp = chunk.timestamp;
      dec.output(f);
    },
  });
  await tick();
  const id = b.host.streamOpen();
  b.host.streamH264(id, AVCC, 16, 16);

  // Repeated isolated transient errors (more than MAX_DECODER_FAIL_STREAK = 3) must always recover
  // because each successful output resets failStreak to 0.
  for (let round = 0; round < 5; round++) {
    const base = (round + 1) * 10_000;
    b.host.streamFrame(id, [1], true, base);
    assert.deepEqual(b.drainEvents(id), [`f ${base} 16 16`]);
    throwNext = true;
    b.host.streamFrame(id, [1], false, base + 1000);
    assert.deepEqual(b.drainEvents(id), [`d ${base + 1000}`, 'b']);
  }
  assert.equal(b.decoders.length, 5);
  b.host.streamClose(id);
});

test('event queue drains large backlogs in FIFO order and coalesces duplicate pending broken events', async () => {
  const b = errorBrowser();
  await tick();
  const id = b.host.streamOpen();
  // Enqueue 4096 dropped-frame events before any decoder config.
  const N = 4096;
  for (let i = 0; i < N; i++) {
    b.host.streamFrame(id, [1], false, i);
  }
  const drained = b.drainEvents(id);
  assert.equal(drained.length, N);
  assert.equal(drained[0], 'd 0');
  assert.equal(drained[N - 1], `d ${N - 1}`);
  assert.equal(b.host.streamNext(id), '');

  // Coalesce repeated 'b' events while one is already pending, then allow a new 'b' once drained.
  b.host.streamH264(id, AVCC, 16, 16);
  b.decoders[0].error(new Error('first'));
  // Trigger a second error on a freshly recreated decoder before draining 'b'.
  b.host.streamFrame(id, [1], true, 1);
  b.decoders[1].error(new Error('second'));
  const events = b.drainEvents(id);
  assert.equal(events.filter(e => e === 'b').length, 1, 'duplicate pending b must be coalesced');

  // After draining 'b', a subsequent failure emits 'b' again.
  b.host.streamFrame(id, [1], true, 2);
  b.decoders[2].error(new Error('third'));
  // (failStreak reached 3 on 0-output failures, so reset via fresh config)
  b.drainEvents(id);
  b.host.streamH264(id, AVCC, 16, 16);
  b.decoders[3].error(new Error('fresh'));
  assert.deepEqual(b.drainEvents(id), ['b']);
  b.host.streamClose(id);
});
