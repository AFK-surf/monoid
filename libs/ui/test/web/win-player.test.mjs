// The Windows player's page (src/host/win_views.cpp kPlayerPage, in WebView2) run on a fake browser: its frames' times
// read from an MP4's sample table by ranges of /media answered in pieces (as the app answers them), in the <video>'s
// time (an edit list's, B-frames' shown out of their order), and a finger's seeks one at a time.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const cpp = readFileSync(new URL('../../src/host/win_views.cpp', import.meta.url), 'utf8');
const lit = cpp.slice(cpp.indexOf('kPlayerPage[] ='), cpp.indexOf(';', cpp.indexOf(')JS";')));
const pageHtml = [...lit.matchAll(/R"JS\(([\s\S]*?)\)JS"/g)].map((m) => m[1]).join('');
const scripts = [...pageHtml.matchAll(/<script>([\s\S]*?)(?=<\/script>|$)/g)].map((m) => m[1]);

function page(file) {
  const bytes = file ? readFileSync(new URL(`../host/${file}`, import.meta.url)) : new Uint8Array(0);
  const said = [];
  const element = () => ({
    style: {}, listeners: new Map(),
    addEventListener(name, f) { this.listeners.set(name, [...(this.listeners.get(name) || []), f]); },
    emit(name) { for (const f of this.listeners.get(name) || []) f(); },
    removeAttribute() {}, load() {}, getContext: () => ({ setTransform() {}, drawImage() {} }),
  });
  const v = element();
  let time = 0, now = 0, nextTimer = 1;
  const timers = new Map();
  const setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { at: now + ms, fn }); return id; };
  const clearTimeout = (id) => { timers.delete(id); };
  const advance = (ms) => {
    now += ms;
    while (true) {
      let due = null;
      for (const [id, t] of timers) if (t.at <= now && (!due || t.at < due.t.at)) due = { id, t };
      if (!due) break;
      timers.delete(due.id);
      due.t.fn();
    }
  };
  Object.assign(v, { paused: true, ended: false, readyState: 4, networkState: 1, seeking: false, buffered: { length: 0 }, duration: 2,
    playbackRate: 1, videoWidth: 64, videoHeight: 36, error: null, seeks: 0, play: () => Promise.resolve(), pause() {} });
  Object.defineProperty(v, 'currentTime', { get: () => time, set(t) { time = t; v.seeking = true; v.seeks++; } });
  v.finishSeek = () => { v.seeking = false; v.emit('seeked'); };
  const k = element();
  // /media by ranges, at most 1 KB an answer (fewer than asked, as the app may give)
  const fetch = async (url, o) => {
    const m = /bytes=(\d+)-(\d*)/.exec(o.headers.Range);
    const a = +m[1], e = Math.min(m[2] ? +m[2] + 1 : bytes.length, bytes.length, a + 1024);
    if (a >= bytes.length) return { status: 416, headers: { get: () => `bytes */${bytes.length}` }, arrayBuffer: async () => new ArrayBuffer(0) };
    const body = bytes.subarray(a, e);
    return { status: 206, headers: { get: (h) => (h === 'Content-Range' ? `bytes ${a}-${e - 1}/${bytes.length}` : null) },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.length) };
  };
  const win = { document: { getElementById: (id) => (id === 'v' ? v : k), createElement: element }, fetch,
    chrome: { webview: { postMessage: (m) => said.push(JSON.parse(m)) } }, innerWidth: 64, innerHeight: 36,
    devicePixelRatio: 1, requestAnimationFrame() {}, setTimeout, clearTimeout, isFinite, Math, JSON, Promise, Map, Uint8Array, DataView,
    String, Number, Array, Infinity };
  win.window = win;
  const ctx = vm.createContext(win);
  for (const s of scripts) vm.runInContext(s, ctx);
  return { P: win.mbuiPlayer, v, said, advance };
}

const framesOf = async (file) => {
  const { P, said } = page(file);
  P.frames();
  for (let i = 0; i < 1000 && !said.some((m) => m.t === 'f'); i++) await new Promise((ok) => setImmediate(ok));
  const f = said.find((m) => m.t === 'f');
  assert.ok(f, 'its frames said');
  return f.f ? f.f.split(',').map(Number) : [];
};
const tenths = (n) => Array.from({ length: n }, (_, i) => i * 100);
const near = (got, want) => {
  assert.equal(got.length, want.length);
  got.forEach((x, i) => assert.ok(Math.abs(x - want[i]) < 0.01, `frame ${i}: ${x}, not ${want[i]}`));
};

test('an MP4\'s frames\' times, its index first', async () => near(await framesOf('playcheck.mp4'), tenths(10)));

test('an AV1 MP4\'s frames\' times', async () => near(await framesOf('playcheck-av1.mp4'), tenths(50)));

test('B-frames shown out of their order, its edit list taking its first shown frame to 0, its index at its end', async () =>
  near(await framesOf('playcheck-bframes.mp4'), tenths(20)));

test('a file of another kind: no frames, said so', async () => assert.deepEqual(await framesOf('playcheck.webm'), []));

test('a finger\'s seeks, exact or near, wait for the one going: the last asked taken up once it is there', () => {
  const { P, v } = page('');
  P.scrub(true);
  P.seek(1000, false);
  assert.equal(v.currentTime, 1);
  P.seek(1500, false);
  P.seek(2000, true);
  P.seek(1200, false);
  assert.equal(v.seeks, 1, 'none while the first goes');
  v.finishSeek();
  assert.equal(v.seeks, 2);
  assert.equal(v.currentTime, 1.2);
  // let go while one goes: the last asked once it is there, and nothing after
  P.seek(900, false);
  P.scrub(false);
  assert.equal(v.seeks, 2);
  v.finishSeek();
  assert.equal(v.currentTime, 0.9);
  v.finishSeek();
  assert.equal(v.seeks, 3);
  // no finger on it: at once
  P.seek(500, false);
  assert.equal(v.seeks, 4);
  assert.equal(v.currentTime, 0.5);
});

test('a player stuck buffering logs its diagnostic state once after 3 s, and cancels if playback recovers', () => {
  const { P, v, said, advance } = page('');
  v.paused = false;
  v.readyState = 1;
  v.networkState = 1;
  v.buffered = { length: 1, start: () => 0, end: () => 3.1 };
  v.getVideoPlaybackQuality = () => ({ totalVideoFrames: 77, droppedVideoFrames: 2 });
  P.seek(1269, false);
  P.play();
  v.emit('waiting');
  advance(2999);
  assert.equal(said.filter((m) => m.t === 'l').length, 0);
  advance(1);
  const logs = said.filter((m) => m.t === 'l');
  assert.equal(logs.length, 1);
  assert.match(logs[0].m, /^stall ct=1\.269 d=2\.000 rs=1 ns=1 sk=1 want=1 pau=0 end=0 sz=64x36 ev=waiting buf=\[0\.00-3\.10\] dec=77\/2$/);
  // repeated events during the same stall do not spam another log
  v.emit('stalled');
  advance(5000);
  assert.equal(said.filter((m) => m.t === 'l').length, 1);
  // recovering before 3 s on a later stall cancels the timer
  v.readyState = 4;
  v.emit('canplay');
  v.readyState = 1;
  v.emit('waiting');
  advance(1500);
  v.readyState = 3;
  v.emit('canplay');
  advance(5000);
  assert.equal(said.filter((m) => m.t === 'l').length, 1);
});

test('a rejected play() promise and a media error message are reported to the host', async () => {
  const { P, v, said } = page('');
  v.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  P.play();
  await new Promise((ok) => setImmediate(ok));
  assert.ok(said.some((m) => m.t === 'l' && m.m === 'play rejected: NotAllowedError: blocked'));
  v.error = { code: 3, message: 'PIPELINE_ERROR_DECODE' };
  v.emit('error');
  assert.ok(said.some((m) => m.t === 's' && m.err === 3 && m.emsg === 'PIPELINE_ERROR_DECODE'));
});
