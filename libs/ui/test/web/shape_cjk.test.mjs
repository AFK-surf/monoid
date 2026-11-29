// A paragraph of Han with no spaces is measured cluster by cluster (web/host.js H.shape): a Han character after a Han
// character starts a word of its own, where it had been measured as a prefix of the whole run growing to its end at
// each cluster (500 characters, 125,000 measured: a frame of 70-110 ms). What it gives is what the prefixes gave
// wherever no kerning pair joins two Han characters: Latin's pairs, and the pairs of punctuation beside Han, are kept
// in their words. It holds web/host.js alone, run in Node with a canvas whose widths are a model's (each character's
// own, and a few pairs'), not a browser's fonts.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../web/host.js', import.meta.url), 'utf8');

// The model's widths: a Han character or CJK punctuation 16, an ASCII one 8, a space 4, a zero width non-joiner none
// and joining no pair; and pairs that move what follows them in (Latin's kerning, the spacing a browser trims between
// CJK punctuation, a Han character beside punctuation or Latin).
const PAIRS = { AV: -1, To: -0.75, '，「': -8, '」。': -8, '字，': -0.25, '」字': -0.5, '国A': -0.5, 'A国': -0.25 };
const own = (ch) => (ch === '‌' ? 0 : ch === ' ' ? 4 : ch.codePointAt(0) < 0x80 ? 8 : 16);
function modelWidth(s) {
  const cs = [...s];
  let w = 0;
  for (let i = 0; i < cs.length; i++) {
    w += own(cs[i]);
    if (i > 0) w += PAIRS[cs[i - 1] + cs[i]] || 0;
  }
  return w;
}

function browser() {
  const element = () => ({
    style: {}, listeners: new Map(),
    addEventListener(name, f) { this.listeners.set(name, [...(this.listeners.get(name) || []), f]); },
    dispatch(name, e) { for (const f of this.listeners.get(name) || []) f(e); },
  });
  const measured = { calls: 0, chars: 0 };
  const ctx2d = { font: '', measureText(s) {
    measured.calls++;
    measured.chars += [...s].length;
    return { width: modelWidth(s), actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 };
  } };
  const document = { createElement: () => ({ ...element(), getContext: () => ctx2d }),
    getElementById: () => element(), addEventListener() {} };
  const win = { ...element(), document, navigator: { platform: 'MacIntel' }, location: { search: '' }, URLSearchParams,
    Intl, queueMicrotask, devicePixelRatio: 1, performance: { now: () => 0 }, requestAnimationFrame() {} };
  win.window = win;
  vm.runInNewContext(source, win, { filename: 'host.js' });
  return { H: win.__mbhost, measured };
}

// What the prefixes gave (H.shape before): a word ends only at a blank; a cluster starts where the word up to and with
// it ends, less its own width; it advances to where the next starts, the last of a word to where the word ends.
function prefixAdvances(text) {
  const segs = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].map((s) => s.segment);
  const blank = (c) => /^\s+$/.test(c);
  const xs = [];
  let word = 0;
  for (let i = 0; i < segs.length; i++) {
    if (blank(segs[i])) { word = i + 1; continue; }
    xs[i] = modelWidth(segs.slice(word, i + 1).join('')) - modelWidth(segs[i]);
  }
  const out = [];
  word = 0;
  for (let i = 0; i < segs.length; i++) {
    const c = segs[i];
    if (blank(c)) { out.push(modelWidth(c)); word = i + 1; continue; }
    const last = i + 1 >= segs.length || blank(segs[i + 1]);
    const end = last ? modelWidth(segs.slice(word, i + 1).join('')) : xs[i + 1];
    out.push(Math.max(0, end - xs[i]));
  }
  return out;
}

function shaped(H, text, style = 0) {
  const out = new Float64Array(4 * (text.length + 1));
  const n = H.shape(text, 16, 400, style, out);
  const advances = [];
  for (let k = 0; k < n; k++) advances.push(out[k * 4 + 2]);
  return advances;
}

const HAN = '天地玄黄宇宙洪荒日月盈昃辰宿列张寒来暑往秋收冬藏闰余成岁律吕调阳云腾致雨露结为霜金生丽水玉出昆冈剑号巨阙珠称夜光';

test('500 Han characters with no space are measured cluster by cluster, not as prefixes', () => {
  const text = Array.from({ length: 500 }, (_, i) => HAN[i % HAN.length]).join('');
  const b = browser();
  const advances = shaped(b.H, text);
  assert.equal(advances.length, 500);
  assert.deepEqual(advances, prefixAdvances(text), 'each advances as the prefixes had it');
  // before: 500 prefixes of up to 500 characters, 125,250 characters measured
  assert.ok(b.measured.calls < 1200, `measureText called ${b.measured.calls} times`);
  assert.ok(b.measured.chars < 3 * 500, `${b.measured.chars} characters measured`);
});

test('Han beside punctuation, Latin and spaces advances as the prefixes had it', () => {
  for (const text of [
    '天地，「玄黄」。宇宙洪荒',
    '我的字，「引号」字和标点',
    '中国AVTo国A国 To AVA 英文Tokyo混排',
    'AVATAR Total 国A V',
    '𠀀𠀁𪚥龘㐀豈 字字',
    '',
    '字',
  ]) {
    const b = browser();
    assert.deepEqual(shaped(b.H, text), prefixAdvances(text), JSON.stringify(text));
  }
});

test('words with no ligatures (letter spacing) are measured the same way', () => {
  const text = '天地玄黄AV宇宙，「洪荒」';
  const b = browser();
  // (a zero width non-joiner between clusters keeps the model's pairs apart, as it keeps the browser's ligatures)
  const advances = shaped(b.H, text, 8);
  const segs = [...text];
  assert.deepEqual(advances, segs.map((c) => own(c)));
});

test('long unbroken ASCII URL/path/JSON is measured in O(L), not O(L^2), with exact advances', () => {
  const url = 'https://app.still.fail/o/01M3HNG540559HJG7H4RCWW0TE/021f71b0713034920b2879b925aaaf3f6e177668046da38347495a3fe573904b/AVTo';
  const b = browser();
  const advances = shaped(b.H, url);
  assert.deepEqual(advances, prefixAdvances(url));
  // O(L^2) would measure ~120 prefixes (~7260 chars); pairwise + wholeW measures unique chars + unique pairs + whole word once.
  assert.ok(b.measured.chars < 4 * url.length, `expected O(L) chars measured, got ${b.measured.chars}`);
  // Repeat call on same URL must not explode calls either; repeated shorter words hit wordAdv with 0 measureText calls.
  const b2 = browser();
  const prose = 'AVATAR Total To AVATAR Total To';
  assert.deepEqual(shaped(b2.H, prose), prefixAdvances(prose));
  const afterFirst = b2.measured.calls;
  assert.deepEqual(shaped(b2.H, prose), prefixAdvances(prose));
  assert.equal(b2.measured.calls, afterFirst, 'warm repeated words make 0 measureText calls');
});

test('3-char ligature width divergence triggers exact prefix fallback and caches the fallback', () => {
  const trigramWidth = (s) => {
    let w = modelWidth(s);
    for (let i = 0; i + 2 < s.length; i++) {
      if (s.slice(i, i + 3) === 'ffi') w -= 2.5;
    }
    return w;
  };
  const element = () => ({
    style: {}, listeners: new Map(),
    addEventListener(name, f) { this.listeners.set(name, [...(this.listeners.get(name) || []), f]); },
  });
  let calls = 0;
  const ctx2d = { font: '', measureText(s) {
    calls++;
    return { width: trigramWidth(s), actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 };
  } };
  const document = { createElement: () => ({ ...element(), getContext: () => ctx2d }),
    getElementById: () => element(), addEventListener() {} };
  const win = { ...element(), document, navigator: { platform: 'MacIntel' }, location: { search: '' }, URLSearchParams,
    Intl, queueMicrotask, devicePixelRatio: 1, performance: { now: () => 0 }, requestAnimationFrame() {} };
  win.window = win;
  vm.runInNewContext(source, win, { filename: 'host.js' });
  const H = win.__mbhost;

  const word = 'office';
  const expected = (() => {
    const xs = [];
    for (let i = 0; i < word.length; i++) xs[i] = trigramWidth(word.slice(0, i + 1)) - trigramWidth(word[i]);
    return xs.map((x, i) => Math.max(0, (i + 1 < word.length ? xs[i + 1] : trigramWidth(word)) - x));
  })();
  assert.deepEqual(shaped(H, word), expected, '3-char ligature falls back to exact prefix advances');
  const callsAfterFirst = calls;
  assert.deepEqual(shaped(H, word), expected, 'cached fallback stays exact');
  assert.equal(calls, callsAfterFirst, 'warm fallback word makes 0 measureText calls');
});

test('style & 8 (no ligatures) and style & 32 (tabular digits) stay isolated across wordAdv cache', () => {
  const b = browser();
  // 'AV' has -1 kerning under style=0, 0 kerning under style=8
  assert.deepEqual(shaped(b.H, 'AV', 0), [7, 8]);
  assert.deepEqual(shaped(b.H, 'AV', 8), [8, 8]);
  assert.deepEqual(shaped(b.H, 'AV', 0), [7, 8]);
  // Tabular digits (style=32) vs regular (style=0): custom model where '1' is narrower than '8'
  const element = () => ({ style: {}, addEventListener() {} });
  let tabCalls = 0;
  const ctx2d = { font: '', measureText(s) {
    tabCalls++;
    let w = 0;
    for (const ch of s) w += ch === '1' ? 5 : ch === '8' ? 10 : 8;
    return { width: w, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 4 };
  } };
  const document = { createElement: () => ({ ...element(), getContext: () => ctx2d }),
    getElementById: () => element(), addEventListener() {} };
  const win = { ...element(), document, navigator: { platform: 'MacIntel' }, location: { search: '' }, URLSearchParams,
    Intl, queueMicrotask, devicePixelRatio: 1, performance: { now: () => 0 }, requestAnimationFrame() {} };
  win.window = win;
  vm.runInNewContext(source, win, { filename: 'host.js' });
  const H = win.__mbhost;
  assert.deepEqual(shaped(H, '18A', 0), [5, 10, 8]);
  assert.deepEqual(shaped(H, '18A', 32), [10, 10, 8]);
  assert.deepEqual(shaped(H, '18A', 0), [5, 10, 8]);
  const beforeDigits = tabCalls;
  shaped(H, '1111111111', 32);
  assert.ok(tabCalls - beforeDigits <= 2, `tabWidth should be cached per font, saw ${tabCalls - beforeDigits} calls`);
});

test('monochrome glyphs skip getImageData, cache bounds across 4 subpixel phases, and color glyphs still scan pixels', async () => {
  const element = () => ({ style: {}, addEventListener() {} });
  let measureCalls = 0, getImageDataCalls = 0;
  const uploadedSources = [];
  const gl = new Proxy({}, { get(_, name) {
    if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
    if (name === 'texSubImage2D') return (...args) => uploadedSources.push(args.at(-1));
    if (typeof name === 'string' && /^[A-Z0-9_]+$/.test(name)) return 1;
    return () => ({});
  } });
  const mainCanvas = { ...element(), width: 0, height: 0, getContext: () => gl,
    getBoundingClientRect: () => ({ width: 256, height: 256, left: 0, top: 0 }) };
  const canvases = [];
  const ctx2d = {
    font: '', fillStyle: '', textBaseline: '',
    measureText(s) {
      measureCalls++;
      return { width: 10, actualBoundingBoxLeft: 1, actualBoundingBoxRight: 9, actualBoundingBoxAscent: 11, actualBoundingBoxDescent: 3 };
    },
    clearRect() {},
    fillText() {},
    getImageData(x, y, w, h) {
      getImageDataCalls++;
      const data = new Uint8ClampedArray(w * h * 4);
      // Mark one bright orange pixel to verify color detection
      data[0] = 255; data[1] = 128; data[2] = 0; data[3] = 255;
      return { data, width: w, height: h };
    },
  };
  const fonts = new Set();
  const document = {
    ...element(), fonts, body: element(), title: '',
    createElement: (tag) => {
      const c = { ...element(), width: 0, height: 0, getContext: () => ctx2d };
      if (tag === 'canvas') canvases.push(c);
      return c;
    },
    getElementById: (id) => id === 'c' ? mainCanvas : element(),
  };
  const win = {
    ...element(), document, navigator: { platform: 'MacIntel' }, location: { search: '' }, URLSearchParams,
    Intl, queueMicrotask, devicePixelRatio: 2, performance: { now: () => 0 }, requestAnimationFrame() {},
    FontFace: class { constructor(family) { this.family = family; } load() { return Promise.resolve(this); } },
  };
  win.window = win;
  vm.runInNewContext(source, win, { filename: 'host.js' });
  const H = win.__mbhost;
  H.run('test', () => {}, () => {}, () => {}, () => {}, () => {});
  const out = new Float64Array(8);

  // Monochrome Han char across all 4 subpixel phases: 1 measureText, 0 getImageData, uploads rc directly
  const baseKey = H.textKey('中', 16, 400, 0);
  measureCalls = 0; getImageDataCalls = 0; uploadedSources.length = 0;
  for (let sub = 0; sub < 4; sub++) {
    const k = baseKey | (sub << 26);
    H.glyph(k, out);
    assert.equal(out[6], 0, 'Han glyph is monochrome');
    H.glyphPut(k, sub * 40, 0);
  }
  assert.equal(measureCalls, 1, 'bounds cached across all 4 subpixel phases');
  assert.equal(getImageDataCalls, 0, 'monochrome glyph skips getImageData');
  assert.equal(uploadedSources.length, 4);
  const rc = canvases[1];
  for (const src of uploadedSources) assert.equal(src, rc, 'monochrome glyph uploads rc canvas directly');

  // Color-capable emoji/symbols still run getImageData and detect color=1
  for (const ch of ['🔥', '©', '®', '〰', '〽', '1️⃣']) {
    const prev = getImageDataCalls;
    const k = H.textKey(ch, 16, 400, 0);
    H.glyph(k, out);
    assert.equal(getImageDataCalls, prev + 1, `${ch} must run getImageData`);
    assert.equal(out[6], 1, `${ch} detects color`);
    H.glyphPut(k, 0, 64);
    assert.ok(uploadedSources.at(-1) !== rc && uploadedSources.at(-1).data, `${ch} uploads ImageData`);
  }

  // Face change invalidates cached bounds (boundsGen++)
  H.faceAddBytes(1, new Uint8Array(4), 400);
  await new Promise((r) => setTimeout(r, 0));
  const beforeAfterFace = measureCalls;
  H.glyph(baseKey, out);
  assert.equal(measureCalls, beforeAfterFace + 1, 'face change invalidates cached glyph bounds');

  // Custom face >= 7 (FACE_TRY): COLR/color font detected on ASCII probe, and faceClear(7) invalidates bounds
  H.faceAddBytes(7, new Uint8Array(4), 400);
  await new Promise((r) => setTimeout(r, 0));
  const k7 = H.textKey('A', 16, 400, 7 << 8);
  const gBefore7 = getImageDataCalls;
  H.glyph(k7, out);
  assert.equal(getImageDataCalls, gBefore7 + 1, 'first ASCII glyph on custom face probes color');
  assert.equal(out[6], 1, 'COLR custom face preserves color=1 on ASCII');
  // Subsequent glyph on same color custom face keeps scanning
  const k7b = H.textKey('B', 16, 400, 7 << 8);
  H.glyph(k7b, out);
  assert.equal(getImageDataCalls, gBefore7 + 2, 'detected COLR custom face continues scanning');
  assert.equal(out[6], 1);
  // faceClear(7) triggers textChangedFor(7) which must invalidate cached bounds on k7
  H.faceClear(7);
  const mBeforeClear7 = measureCalls;
  H.glyph(k7, out);
  assert.equal(measureCalls, mBeforeClear7 + 1, 'faceClear(>=7) invalidates cached glyph bounds');

  // Monochrome custom face (slot 8): first alphanumeric probes once, then subsequent ASCII letters & punctuation skip getImageData
  let emitColor = false;
  const origGetImg = ctx2d.getImageData;
  ctx2d.getImageData = (x, y, w, h) => {
    if (emitColor) return origGetImg(x, y, w, h);
    getImageDataCalls++;
    const data = new Uint8ClampedArray(w * h * 4);
    data[3] = 255; // pure black opaque pixel (monochrome)
    return { data, width: w, height: h };
  };
  H.faceAddBytes(8, new Uint8Array(4), 400);
  await new Promise((r) => setTimeout(r, 0));
  const k8a = H.textKey('A', 16, 400, 8 << 8);
  const k8b = H.textKey('B', 16, 400, 8 << 8);
  const k8p = H.textKey('-', 16, 400, 8 << 8);
  const gBefore8 = getImageDataCalls;
  H.glyph(k8a, out);
  assert.equal(getImageDataCalls, gBefore8 + 1, 'first alphanumeric on monochrome custom face probes once');
  assert.equal(out[6], 0);
  H.glyph(k8b, out);
  H.glyph(k8p, out);
  assert.equal(getImageDataCalls, gBefore8 + 1, 'subsequent ASCII letters and punctuation skip getImageData');
  assert.equal(out[6], 0);
});

test('unsafe combining BMP code points, CRLF, cap truncation, ideographic space key, \\r key parity, noLig O(L), and single-font eviction', () => {
  const b = browser();
  // U+302A..U+302F, U+FF9E/FF9F, \r\n must fall through to Intl.Segmenter (1 cluster, not 2)
  for (const [str, wantLen] of [['a\u302A', 1], ['a\u302F', 1], ['ｶ\uFF9E', 1], ['ｶ\uFF9F', 1], ['\r\n', 1]]) {
    const out = new Float64Array(16);
    const n = b.H.shape(str, 16, 400, 0, out);
    assert.equal(n, wantLen, `${JSON.stringify(str)} must segment as ${wantLen} cluster`);
  }
  // cap truncation must never return > cap or write past out
  const smallOut = new Float64Array(4 * 3);
  const cn = b.H.shape('HelloWorld', 16, 400, 0, smallOut);
  assert.equal(cn, 3, 'cap truncation caps returned cluster count');
  assert.deepEqual([smallOut[2], smallOut[6], smallOut[10]], prefixAdvances('HelloWorld').slice(0, 3));
  // '\u3000' gets a glyph key (>=0), while ' ', '\t', '\n' get -1
  const wsOut = new Float64Array(4 * 4);
  assert.equal(b.H.shape(' \t\n\u3000', 16, 400, 0, wsOut), 4);
  assert.equal(wsOut[3], -1);
  assert.equal(wsOut[7], -1);
  assert.equal(wsOut[11], -1);
  assert.ok(wsOut[15] >= 0, 'ideographic space U+3000 must receive a glyph key');
  // Standalone '\r' in Segmenter path must match H.textKey('\r')
  const crOut = new Float64Array(8);
  assert.equal(b.H.shape('\r', 16, 400, 0, crOut), 1);
  assert.equal(crOut[3], b.H.textKey('\r', 16, 400, 0), 'standalone \\r key matches H.textKey');

  // noLig (style & 8) on long word with kerning pairs (AVTo) must use ZWNJ pairwise without O(L^2) fallback
  const bNoLig = browser();
  const longNoLig = 'AVTo'.repeat(25); // 100 chars
  const nlAdvs = shaped(bNoLig.H, longNoLig, 8);
  assert.deepEqual(nlAdvs, [...longNoLig].map((c) => own(c)));
  assert.ok(bNoLig.measured.chars < 3 * longNoLig.length, `noLig pairwise must stay O(L), measured ${bNoLig.measured.chars} chars`);

  // Single-font eviction: flooding >16384 unique words in ONE font must evict wordAdv and re-measure evicted word
  const bEvict = browser();
  const evOut = new Float64Array(4 * 32);
  bEvict.H.shape('alpha0', 16, 400, 0, evOut);
  const afterAlpha0 = bEvict.measured.calls;
  bEvict.H.shape('alpha0', 16, 400, 0, evOut);
  assert.equal(bEvict.measured.calls, afterAlpha0, 'alpha0 cached before flood');
  for (let i = 1; i <= 16500; i++) bEvict.H.shape('w' + i, 16, 400, 0, evOut);
  const beforeRe = bEvict.measured.calls;
  bEvict.H.shape('alpha0', 16, 400, 0, evOut);
  assert.ok(bEvict.measured.calls > beforeRe, 'advReserve must evict old wordAdv past ADV_MOST in single font');

  // LRU multi-font eviction must decrement advTotal cleanly: 600 fonts (FONT_STATES_MOST=512) evicts oldest font
  const bLru = browser();
  bLru.H.shape('a', 10, 400, 0, evOut);
  for (let i = 1; i <= 600; i++) bLru.H.shape('a', 10 + i / 1024, 400, 0, evOut);
  const beforeLruRe = bLru.measured.calls;
  bLru.H.shape('a', 10, 400, 0, evOut);
  assert.ok(bLru.measured.calls > beforeLruRe, 'oldest font evicted past FONT_STATES_MOST');
});

test('H.glyphPut routes rc only to window 0 and ImageData to popups when winActive is 0 or 1', async () => {
  const uploads = [];
  let getImageDataCalls = 0;
  let lastText = '';
  let rc = null;
  const ctx2d = {
    font: '', textBaseline: '', fillStyle: '',
    measureText: () => ({ width: 10, actualBoundingBoxLeft: 0, actualBoundingBoxRight: 10, actualBoundingBoxAscent: 12, actualBoundingBoxDescent: 3 }),
    clearRect() {},
    fillText(s) { lastText = s; },
    getImageData(_x, _y, w, h) {
      getImageDataCalls++;
      const data = new Uint8ClampedArray(w * h * 4);
      if (lastText === '🔥') { data[0] = 255; data[3] = 255; } else { data[3] = 255; }
      return { data, width: w, height: h };
    },
  };
  const makeGl = (winId) => new Proxy({}, {
    get: (_, name) => {
      if (name === 'getShaderParameter' || name === 'getProgramParameter') return () => true;
      if (name === 'isContextLost') return () => false;
      if (name === 'getParameter') return () => 4096;
      if (name === 'texSubImage2D') return (...args) => { uploads.push({ winId, src: args[args.length - 1] }); };
      return () => ({});
    },
  });
  const style = () => ({ borderTopLeftRadius: '0', borderTopRightRadius: '0', borderBottomRightRadius: '0', borderBottomLeftRadius: '0' });
  const makeDoc = (gl, trackRc) => {
    const makeEl = (tag) => {
      const el = {
        tag, style: {}, children: [], listeners: new Map(), width: 0, height: 0,
        addEventListener(n, f) { this.listeners.set(n, [...(this.listeners.get(n) || []), f]); },
        setAttribute(n, v) { this[n] = v; },
        appendChild(c) { this.children.push(c); return c; },
        insertBefore(c) { this.children.push(c); return c; },
        remove() {},
        getContext(kind, opts) {
          if (kind === '2d') {
            if (trackRc && opts && opts.willReadFrequently) rc = el;
            return ctx2d;
          }
          return gl;
        },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 400, height: 300, right: 400, bottom: 300 }),
        setPointerCapture() {},
      };
      return el;
    };
    const doc = {
      title: '', fonts: new Set(), listeners: new Map(), addEventListener() {},
      createElement: (tag) => makeEl(tag), querySelector: () => null,
    };
    doc.body = makeEl('body'); doc.head = makeEl('head'); doc.documentElement = makeEl('html');
    return doc;
  };
  const gl0 = makeGl(0);
  const doc0 = makeDoc(gl0, true);
  const mainCanvas = doc0.createElement('canvas');
  const ime = doc0.createElement('textarea');
  doc0.body.appendChild(mainCanvas);
  doc0.body.appendChild(ime);
  doc0.getElementById = (id) => (id === 'c' ? mainCanvas : ime);
  const popups = [];
  const mainFrames = [];
  const win = {
    document: doc0, navigator: { platform: 'MacIntel' }, location: { search: '', href: 'http://localhost/' },
    URL, URLSearchParams, Intl, crypto: { randomUUID: () => 'site' }, queueMicrotask, Promise,
    devicePixelRatio: 1, performance: { now: () => 0 }, requestAnimationFrame: (f) => mainFrames.push(f),
    getComputedStyle: style, addEventListener() {}, focus() {}, console: { log() {} },
    open() {
      const wid = popups.length + 1;
      const cdoc = makeDoc(makeGl(wid), false);
      const child = {
        document: cdoc, devicePixelRatio: 1, innerWidth: 400, innerHeight: 300, screenX: 100, screenY: 50,
        closed: false, frames: [], listeners: new Map(), getComputedStyle: style,
        requestAnimationFrame(f) { this.frames.push(f); return this.frames.length; },
        cancelAnimationFrame() {},
        addEventListener(n, f) { this.listeners.set(n, [...(this.listeners.get(n) || []), f]); },
        dispatch(n, e = {}) { for (const f of this.listeners.get(n) || []) f(e); },
        focus() {}, resizeBy() {}, close() { this.closed = true; this.dispatch('pagehide'); },
      };
      popups.push(child);
      return child;
    },
  };
  win.window = win;
  vm.runInNewContext(source, win, { filename: 'host.js' });
  const H = win.__mbhost;
  const todo = new Map();
  H.run('main', () => {
    const wid = H.windows(4, 0, '');
    const fn = todo.get(wid);
    todo.delete(wid);
    if (fn) fn();
  }, () => {}, () => {}, () => {}, () => {});
  await new Promise((r) => setImmediate(r));
  assert.ok(rc && rc !== mainCanvas, 'identified raster canvas rc via willReadFrequently 2d context');
  const out = new Float64Array(8);

  // 1) Single window (winActive === 0, winsOpen === 0): direct rc upload, 0 getImageData
  uploads.length = 0; getImageDataCalls = 0;
  const kA = H.textKey('A', 16, 400, 0);
  H.glyph(kA, out);
  H.glyphPut(kA, 0, 0);
  assert.equal(getImageDataCalls, 0);
  assert.deepEqual(uploads.map((u) => [u.winId, u.src === rc]), [[0, true]]);

  // Open two secondary popup windows (wid 1 and wid 2)
  const w1 = H.windows(1, 0, JSON.stringify({ role: 'aux', w: 400, h: 300 }));
  const w2 = H.windows(1, 0, JSON.stringify({ role: 'aux', w: 400, h: 300 }));
  assert.equal(w1, 1);
  assert.equal(w2, 2);

  // 2) Multi-window with main window active (winActive === 0):
  //    win 0 gets rc; win 1 & win 2 share a single lazily read ImageData
  uploads.length = 0; getImageDataCalls = 0;
  const kB = H.textKey('B', 16, 400, 0);
  H.glyph(kB, out);
  H.glyphPut(kB, 20, 0);
  assert.equal(getImageDataCalls, 1, 'one shared getImageData across both popups');
  const byWin0 = new Map(uploads.map((u) => [u.winId, u.src]));
  assert.equal(byWin0.get(0), rc, 'window 0 uploads rc directly when active');
  assert.ok(byWin0.get(1) !== rc && byWin0.get(1).data, 'popup 1 gets ImageData');
  assert.equal(byWin0.get(2), byWin0.get(1), 'popup 2 reuses the same ImageData');

  // 3) Multi-window with secondary popup active (winActive === 1):
  //    active popup 1 gets ImageData (NOT rc!), inactive window 0 gets rc, popup 2 reuses ImageData
  let ranInPopup = false;
  todo.set(1, () => {
    ranInPopup = true;
    assert.equal(H.windows(4, 0, ''), 1, 'inside popup 1 frame winActive must be 1');
    uploads.length = 0; getImageDataCalls = 0;
    const kC = H.textKey('C', 16, 400, 0);
    H.glyph(kC, out);
    H.glyphPut(kC, 40, 0);
    assert.equal(getImageDataCalls, 1, 'popup-active monochrome glyph reads ImageData once');
    const byWin1 = new Map(uploads.map((u) => [u.winId, u.src]));
    assert.ok(byWin1.get(1) !== rc && byWin1.get(1).data, 'active popup 1 must upload ImageData, never main-doc rc');
    assert.equal(byWin1.get(0), rc, 'inactive main window 0 still uploads rc directly');
    assert.equal(byWin1.get(2), byWin1.get(1), 'popup 2 shares the same ImageData');

    // 4) Color glyph while popup 1 is active: H.glyph reads ImageData once, H.glyphPut does 0 extra reads
    uploads.length = 0; getImageDataCalls = 0;
    const kEmoji = H.textKey('🔥', 16, 400, 0);
    H.glyph(kEmoji, out);
    assert.equal(out[6], 1);
    assert.equal(getImageDataCalls, 1);
    H.glyphPut(kEmoji, 60, 0);
    assert.equal(getImageDataCalls, 1, 'color glyph reuses held.img across all windows without extra getImageData');
    const byWinColor = new Map(uploads.map((u) => [u.winId, u.src]));
    assert.ok(byWinColor.get(0) !== rc && byWinColor.get(0).data);
    assert.equal(byWinColor.get(1), byWinColor.get(0));
    assert.equal(byWinColor.get(2), byWinColor.get(0));
  });
  for (const f of popups[0].frames.splice(0)) f(16);
  assert.equal(ranInPopup, true, 'popup 1 frame callback executed');

  H.windows(3, w1, '');
  H.windows(3, w2, '');
});
