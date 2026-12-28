#!/usr/bin/env node
// End-to-end check of the pure-Pion web bundle (`sh pion/app/scripts/build-stillfail.sh web`): the real
// `stillfail_web.wasm` instantiated with Invar's `pion_wasm_rt_web.mjs` + `pion_host_bridge.mjs` and this app's
// `pion_mbcore_bridge.mjs` and pion-native's `pion_gpu_webgl2.mjs` (through `stillfail_web.mjs`), over an in-memory `globalThis.__mbhost` (host.js's message
// queue as it is) and `globalThis.__mbcore` (web/src/app/core.ts's surface).
//
// Usage: node pion/app/scripts/test-stillfail-web.mjs [bundle_dir]   (default pion/app/out/web)
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createContext, runInContext } from "node:vm";
import { keepHistory, PageHistory } from "../../../web/src/app/page-history.ts";
import { previewViz } from "./web-preview.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bundle = resolve(process.argv[2] ?? join(here, "..", "out", "web"));
const wasmBytes = readFileSync(join(bundle, "stillfail_web.wasm"));

let failures = 0;
const check = (ok, what) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
};

// ---- the browser host: host.js's queue (H.post/postTake/postNext/postJson/postBytes) and frames, drawing nothing ----
const OUTSIDE_POSTED = 11;
const unknownCalls = new Set();
const host = {
  runs: [],
  presents: 0,
  frameRequests: 0,
  stops: 0,
  faces: [],
  said: new Set(),
  logs: [],
  frame: null,
  outside: null,
  clock: 1000,
};
const posted = [];
let postTaken = [];
let postCur = null;
let keyNext = 1;
const H = {
  env: () => "",
  now: () => host.clock,
  wallMs: () => 1_796_000_000_000 + host.clock,
  utcOffsetMin: () => 0,
  run(title, frame) {
    host.runs.push(title);
    host.frame = frame;
  },
  setOutside(f) {
    host.outside = f;
    return true;
  },
  requestFrame() {
    host.frameRequests++;
  },
  post(channel, json, bytes) {
    if (!channel) return;
    const first = posted.length === 0;
    const ch = String(channel);
    const js = String(json);
    const bs = bytes ? new Uint8Array(bytes) : new Uint8Array(0);
    const byteLen = Buffer.byteLength(ch, "utf8") + Buffer.byteLength(js, "utf8") + bs.length;
    posted.push([ch, js, bs, byteLen]);
    if (!first) return;
    if (host.outside) queueMicrotask(() => host.outside(OUTSIDE_POSTED, 0, 0));
    else H.requestFrame();
  },
  postTake() {
    if (posted.length > 0) postTaken = postTaken.concat(posted.splice(0));
    return postTaken.length;
  },
  postPeekBytes() {
    return postTaken.length === 0 ? -1 : postTaken[0][3];
  },
  postNext() {
    postCur = postTaken.shift() || null;
    return postCur ? postCur[0] : "";
  },
  postJson: () => (postCur ? postCur[1] : ""),
  postBytes: () => (postCur ? postCur[2] : new Uint8Array(0)),
  postDrop(channel) {
    const ch = String(channel || "");
    let w = 0;
    for (let i = 0; i < posted.length; i++) {
      if (posted[i][0] !== ch) posted[w++] = posted[i];
    }
    posted.length = w;
    postTaken = postTaken.filter((m) => m[0] !== ch);
  },
  fontMetrics(size, _weight, _style, out) {
    out[0] = size * 0.95;
    out[1] = size * 0.25;
    out[2] = Math.round(size * 1.42);
    out[3] = out[0];
    out[4] = out[1];
    out[5] = 0;
  },
  // one cluster a UTF-16 unit: [index, units, advance, glyph key]
  shape(text, size, _weight, _style, out) {
    host.said.add(String(text));
    const cap = out.length / 4;
    let k = 0;
    for (let i = 0; i < text.length && k < cap; i++, k++) {
      const cu = text.charCodeAt(i);
      out[k * 4] = i;
      out[k * 4 + 1] = 1;
      out[k * 4 + 2] = cu === 0x0a ? 0 : cu >= 0x2e80 ? size : size * 0.55;
      out[k * 4 + 3] = cu === 0x20 || cu === 0x0a ? -1 : keyNext++;
    }
    return k;
  },
  textKey: () => keyNext++,
  glyph: (_key, out) => out.fill(0),
  atlasSize: () => 4096,
  atlasGeneration: () => 0,
  present() {
    host.presents++;
  },
  stop() {
    host.stops++;
  },
  faceAddAsync(face) {
    host.faces.push({ face, bytes: null });
    return true;
  },
  faceAddBytes(face, bytes) {
    host.faces.push({ face, bytes: new Uint8Array(bytes) });
    return true;
  },
  log: (s) => host.logs.push(s),
};
globalThis.__mbhost = new Proxy(H, {
  get(target, name) {
    if (name in target) return target[name];
    if (typeof name !== "string") return undefined;
    unknownCalls.add(name);
    return () => 0;
  },
});

// ---- the page's core (web/src/app/core.ts's __mbcore), answering through the host's queue on "core" ----
const core = { starts: [], sends: [], stops: 0, signIns: [] };
const pageCore = {
  start(dataDir, cloud, beta) {
    core.starts.push({ dataDir, cloud, beta });
    return true;
  },
  send(json, bytes) {
    core.sends.push({ msg: JSON.parse(json), bytes });
  },
  stop() {
    core.stops++;
  },
  signIn(url) {
    core.signIns.push(url);
    return true;
  },
};
const coreSays = (message, bytes) => globalThis.__mbhost.post("core", JSON.stringify(message), bytes);
const settle = () => new Promise((r) => setTimeout(r, 0));
const drawFrames = async (n) => {
  for (let i = 0; i < n; i++) {
    host.clock += 16;
    host.frame(1280, 800, 2, host.clock);
    await settle();
  }
};
const resetHost = () => {
  Object.assign(host, { runs: [], presents: 0, frameRequests: 0, stops: 0, faces: [], frame: null, outside: null });
  posted.length = 0;
  postTaken = [];
  postCur = null;
};
// (the page's address, as auth_redirect and auth_return_to read it, and the tab's history and sessionStorage, as the
// tab's workspace is kept in them: pion_mbcore_bridge.mjs's tabWorkspaceRead/Write)
const setAddress = (pathname, search) => {
  globalThis.location = { origin: "https://app.example", pathname, search, hash: "", href: `https://app.example${pathname}${search}` };
};
setAddress("/chats", "?w=1");
const replaced = [];
globalThis.history = {
  state: null,
  replaceState(_state, _title, to) {
    replaced.push(to);
    const u = new URL(to, "https://app.example");
    setAddress(u.pathname, u.search);
  },
};
const tabStore = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (tabStore.has(k) ? tabStore.get(k) : null),
  setItem: (k, v) => tabStore.set(k, String(v)),
  removeItem: (k) => tabStore.delete(k),
};

// ---- 1. the module's imports: all resolved, no native core's ----
const { bootStillfail, attachPreviewBridge } = await import(pathToFileURL(join(bundle, "stillfail_web.mjs")).href);
const { createPionRuntime } = await import(pathToFileURL(join(bundle, "pion_wasm_rt_web.mjs")).href);
const { attachHostBridge } = await import(pathToFileURL(join(bundle, "pion_host_bridge.mjs")).href);
const { attachGpuBridge } = await import(pathToFileURL(join(bundle, "pion_gpu_webgl2.mjs")).href);
const { attachMbcoreBridge, macChrome, tabWorkspaceRead, tabWorkspaceWrite, tabWorkspaceForgetStale, TAB_WORKSPACE_KEY, TAB_WORKSPACE_LINK_KEY } = await import(
  pathToFileURL(join(bundle, "pion_mbcore_bridge.mjs")).href
);
{
  const rt = createPionRuntime({});
  attachHostBridge(rt);
  attachMbcoreBridge(rt);
  attachPreviewBridge(rt);
  attachGpuBridge(rt);
  const app = new WebAssembly.Module(wasmBytes);
  // The page fetches one language. Linking the core's catalog here would ship all five a second time.
  const provenance = WebAssembly.Module.customSections(app, "pion.provenance");
  const packages = provenance.flatMap((section) => JSON.parse(new TextDecoder().decode(section)).packages.map((p) => p.name));
  const valid = provenance.length === 1 && packages.includes("stillfail_web") && !packages.includes("i18n");
  check(valid, "the web app links no client-core i18n catalog" +
    (valid ? "" : ` (pion.provenance sections: ${provenance.length}, packages: ${packages.join(", ") || "none"})`));
  const imports = WebAssembly.Module.imports(app);
  const unresolved = imports.filter((i) => i.kind === "function" && typeof rt.imports[i.module]?.[i.name] !== "function");
  const native = imports.filter((i) => i.name.startsWith("pion_mbc_"));
  const coreImports = imports.filter((i) => i.name.startsWith("mb_core_web_") || i.name.startsWith("mb_stillfail_web_"));
  console.log(`imports: ${imports.length} (${coreImports.length} core/link: ${coreImports.map((i) => i.name).join(", ")})`);
  check(unresolved.length === 0, `0 unresolved Wasm imports${unresolved.length ? ": " + unresolved.map((i) => i.name).join(", ") : ""}`);
  check(native.length === 0, "0 native pion_mbc_* imports");
  check(coreImports.length === 18 && coreImports.some((i) => i.name === "mb_stillfail_web_preview_want"), "all 18 mb_core_web_*/mb_stillfail_web_* imports present");
  check(
    ["mb_stillfail_web_tab_workspace", "mb_stillfail_web_tab_workspace_set", "mb_stillfail_web_tab_workspace_forget_stale"].every((n) => coreImports.some((i) => i.name === n)),
    "the tab's workspace imports present",
  );
  const gpuImports = imports.filter((i) => i.name.startsWith("pion_gpu_"));
  check(gpuImports.length > 0, `the recap's ThreeP device imports pion_gpu_* (${gpuImports.length}), each the WebGL2 bridge's`);
}

// Preview payloads must match the strings the native app uses. Test the bridge
// separately from the frames so the browser host never has to execute a guest script.
{
  const name = "preview-viz.txt";
  const body = previewViz();
  check(readFileSync(join(bundle, name), "utf8") === body, "preview-viz.txt matches the native source");
  const parts = body.split("\u001d").slice(0, -1);
  check(parts.every((s) => !wasmBytes.includes(s.slice(0, 512)) && !wasmBytes.includes(s.slice(-512))), "visualization is outside the app Wasm");
  check(!wasmBytes.includes("window.StillFailPreviewNative") && !wasmBytes.includes("top.StillFailPreviewNative"), "native preview scripts are outside the app Wasm");
  const asked = [];
  const replies = [];
  const rt = createPionRuntime({});
  const wasmUrl = pathToFileURL(join(bundle, "stillfail_web.wasm")).href + "?b=build1&h=wasmhash&r=1";
  let deployed = "current";
  attachPreviewBridge(rt, {
    wasmUrl,
    fetchImpl: async (url, init) => {
      asked.push([url, init]);
      if (asked.length === 1) throw new TypeError("offline");
      if (asked.length === 2) return new Response("missing", { status: 404 });
      const file = readFileSync(fileURLToPath(url));
      if (deployed === "changed") file[0] ^= 1; // still the right tag, from a newer build
      return new Response(file, { headers: { "cache-control": deployed === "current" ? "immutable" : "no-store" } });
    },
  });
  const want = rt.imports.pion_rt.mb_stillfail_web_preview_want;
  const post = H.post;
  try {
    H.post = (channel, stale, bytes) => replies.push([channel, bytes, JSON.parse(stale)]);
    check(asked.length === 0, "installing the preview bridge fetches nothing");
    await want();
    await want();
    check(replies.length === 2 && replies.every(([ch, bytes, stale]) => ch === "asset:" + name && !bytes && !stale), "offline and missing files release the preview without asking for a refresh");
    await want();
    const [url, init] = asked[2];
    const [ch, bytes] = replies[2];
    check(url === new URL(name + "?b=build1", wasmUrl).href && init.mode === "same-origin" && init.redirect === "error", "preview uses the app version and refuses redirects");
    check(ch === "asset:" + name && Buffer.from(bytes).equals(Buffer.from(body)), "preview delivered intact after retry");
    deployed = "changed";
    await want();
    check(replies.at(-1)[2] === true && replies.at(-1)[1] === null, "preview requests a refresh and withholds changed bytes after deployment");
    deployed = "unchanged";
    await want();
    check(replies.at(-1)[2] === false && Buffer.from(replies.at(-1)[1]).equals(Buffer.from(body)), "preview still works after an unrelated deployment");
  } finally {
    H.post = post;
  }
}

// ---- 2. control: a page without __mbcore (core_linked 0) runs the app without starting a core ----
const printed = [];
let lastBoot = null;
// (the page's words files, as the server gives them: each address asked noted, `wordsDown` a network that is not there)
const wordsAsked = [];
let wordsDown = false;
const wordsFetch = async (url) => {
  const name = new URL(url).pathname.split("/").at(-1);
  wordsAsked.push(name);
  if (wordsDown) throw new TypeError("offline");
  return new Response(readFileSync(join(bundle, name)));
};
const boot = async (wordsLang = "zh") => (lastBoot = await bootStillfail({ wasmBytes, wordsLang, wordsUrl: (l) => `https://app.example/mbui/words-${l}.txt`, fetchImpl: wordsFetch, print: (s) => printed.push(String(s)), eprint: (s) => printed.push(String(s)) }));
delete globalThis.__mbcore;
await boot();
await drawFrames(2);
check(host.runs.length === 1 && host.presents > 0, `control: host_web ran and drew without a core (${host.presents} presents)`);
check(core.starts.length === 0 && core.sends.length === 0, "control: no core started, nothing sent");

// ---- 3. still.fail's page: host_web starts, the app starts __mbcore, subscribes, and acts on what it answers ----
resetHost();
globalThis.__mbcore = pageCore;
const assets = (globalThis.__mbassets = {});
// (opened on a workspace by its address: `?workspace=` taken off it in place and kept by the tab)
setAddress("/chats", "?w=1&workspace=ws-b");
tabStore.clear();
replaced.length = 0;
await boot();
check(
  location.search === "?w=1" && replaced.length === 1 && tabStore.get(TAB_WORKSPACE_KEY) === "ws-b",
  `the address's ?workspace= read by the app, taken off in place (${JSON.stringify(replaced)}) and kept by the tab`,
);
check(host.runs.length === 1 && typeof host.frame === "function", `host_web started the run (mb_web_run: ${JSON.stringify(host.runs)})`);
check(core.starts.length === 1, `__mbcore.start called once (${JSON.stringify(core.starts)})`);
check(core.starts[0]?.cloud === "https://app.still.fail" && core.starts[0]?.beta === false, "start's cloud and beta as sfcore::start gives them");
await drawFrames(3);
check(host.presents > 0, `frames drawn (${host.presents} presents)`);
const accountsSub = core.sends.find((s) => s.msg.subscribe?.topic === "accounts");
check(accountsSub !== undefined && accountsSub.bytes === null, `app -> core JSON: ${JSON.stringify(accountsSub?.msg)}`);
check(!wordsAsked.some((name) => name.startsWith("preview-")), "no preview file requested at startup");
const beforeAnswer = core.sends.length;
check(!core.sends.some((s) => s.msg.call === "auth.begin"), "no auth.begin before the core says who is signed in");

// the core says nobody is signed in: the web app signs in on its own page (sfcore web_sign_in_needed -> auth.begin)
coreSays({ id: accountsSub.msg.id, value: [] });
await settle();
await drawFrames(2);
const begin = core.sends.slice(beforeAnswer).find((s) => s.msg.call === "auth.begin");
check(begin !== undefined, `core -> app answer taken: app -> core ${JSON.stringify(begin?.msg)}`);
check(
  begin?.msg.params?.redirect_uri === "https://app.example/auth/callback" && begin?.msg.params?.return_to === "/chats?w=1",
  "auth.begin's redirect_uri/return_to from the page's address (mb_core_web_auth_redirect/return_to)",
);
check(
  tabStore.get(TAB_WORKSPACE_KEY) === "ws-b" && tabStore.get(TAB_WORKSPACE_LINK_KEY) === "ws-b",
  "signed out on first sight: the link's ws-b kept through the sign-in page (return_to has no ?workspace= now)",
);
// the core gives the login page: the app hands it to the page's sign-in (ffi_web_auth -> __mbcore.signIn)
coreSays({ id: begin.msg.id, ok: { url: "https://cloud.example/login?state=s1" } });
await settle();
await drawFrames(2);
check(
  core.signIns.length === 1 && core.signIns[0] === "https://cloud.example/login?state=s1",
  `second round trip: __mbcore.signIn(${JSON.stringify(core.signIns)})`,
);

// ---- 4. bytes through the host's queue: a carried file arrives, sf hands its bytes to the host's code face ----
const ttf = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31 + 7) & 0xff);
assets["jetbrains_mono.ttf"] = ttf;
await settle();
await drawFrames(1);
const codeFace = host.faces.find((f) => f.face === 3 && f.bytes);
check(
  codeFace !== undefined && codeFace.bytes.length === ttf.length && codeFace.bytes.every((b, i) => b === ttf[i]),
  `asset bytes in (asset:jetbrains_mono.ttf, ${ttf.length} B) and out of Wasm memory to face 3 byte-identical`,
);

// ---- 5. Inter as the page carries it (WOFF2): taken by sfbase (register_inter_face_raw) and, with the prefs said
// and no face chosen, given to the UI face 1 in the wide frame (sfbase::faces' desktop_face) ----
const prefsSub = core.sends.find((s) => s.msg.subscribe?.topic === "prefs");
coreSays({ id: prefsSub.msg.id, value: {} });
await settle();
await drawFrames(1);
check(!host.faces.some((f) => f.face === 1), "no UI face before Inter arrives (the system's stands in)");
const woff2 = Uint8Array.from({ length: 2048 }, (_, i) => (i === 0 ? 0x77 : (i * 17 + 3) & 0xff));
assets["inter.woff2"] = woff2;
await settle();
await drawFrames(2);
const uiFace = host.faces.find((f) => f.face === 1 && f.bytes);
check(
  uiFace !== undefined && uiFace.bytes.length === woff2.length && uiFace.bytes.every((b, i) => b === woff2[i]),
  `inter.woff2 (${woff2.length} B) through sfbase to face 1 byte-identical (faces: ${JSON.stringify(host.faces.map((f) => [f.face, f.bytes?.length ?? null]))})`,
);

check(host.faces.filter((f) => f.face === 3).length === 1, "the code face given once (Inter's arrival gives no other face again)");

// ---- 6. app -> core bytes: mb_core_web_send_bytes reads JSON and bytes out of the module's memory ----
{
  const { rt } = lastBoot;
  const enc = new TextEncoder();
  const json = enc.encode('{"id":99,"call":"composer.add"}');
  const blob = Uint8Array.from([0, 1, 2, 250, 251, 252]);
  const jp = rt.imports.pion_rt.pion_ptr_alloc(BigInt(json.length));
  const bp = rt.imports.pion_rt.pion_ptr_alloc(BigInt(blob.length));
  new Uint8Array(rt.getMemory().buffer, Number(jp), json.length).set(json);
  new Uint8Array(rt.getMemory().buffer, Number(bp), blob.length).set(blob);
  rt.imports.pion_rt.mb_core_web_send_bytes(jp, BigInt(json.length), bp, BigInt(blob.length));
  const last = core.sends.at(-1);
  check(last.msg.id === 99 && last.bytes instanceof Uint8Array && last.bytes.join() === blob.join(), "app -> core bytes beside JSON (send_bytes)");
}

// ---- 6b. Chrome on a Mac, where the recap is drawn straight into the page: the browser's client hints alone ----
{
  const nav = (platform, name, mobile = false) => ({ userAgentData: { platform, mobile, brands: [{ brand: "Not A(Brand", version: "8" }, { brand: "Chromium", version: "144" }, { brand: name, version: "144" }] } });
  check(macChrome(nav("macOS", "Google Chrome")) === true, "recap: Chrome on a Mac is told");
  const others = [
    nav("Windows", "Google Chrome"), nav("Linux", "Google Chrome"), nav("Chrome OS", "Google Chrome"), nav("Android", "Google Chrome", true),
    nav("macOS", "Google Chrome", true), nav("macOS", "Microsoft Edge"), nav("macOS", "Brave"), nav("macOS", "Opera"), nav("macOS", "Chromium"),
    { userAgentData: { platform: "macOS", mobile: false } }, { userAgent: "Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1.15" }, undefined,
  ];
  check(others.every((n) => macChrome(n) === false), "recap: no other browser or system is, nor one that says nothing");
}

// ---- 6c. the tab's history (web/src/app/page-history.ts) with the built host.js itself beside it, started as the page starts
// it: home, A, B, C, the browser's back, then its forward ----
{
  // What host.js asks of a page as it loads, all but the tab's history answered by one stand-in for anything.
  const any = new Proxy(function () {}, {
    get: (_t, k) => (k === Symbol.toPrimitive ? () => 0 : k === Symbol.iterator ? function* () {} : k === "then" ? undefined : any),
    apply: () => any, construct: () => any, set: () => true, has: () => true,
  });
  const walk = (started) => {
    const entries = [{ state: null, url: "/#home" }];
    let at = 0;
    const popped = [];
    const history = {
      get state() { return entries[at].state; },
      get length() { return entries.length; },
      pushState(state, _t, to) { entries.splice(++at, Infinity, { state, url: to ?? entries[at - 1].url }); },
      replaceState(state, _t, to) { entries[at] = { state, url: to ?? entries[at].url }; },
      // (a move lands at once here; one past either end goes nowhere and says nothing, as a browser's)
      go(by) { if (entries[at + by]) { at += by; for (const f of [...popped]) f({ state: entries[at].state }); } },
      back() { this.go(-1); },
      forward() { this.go(1); },
    };
    const location = { origin: "https://app.example", search: "", pathname: "/", get hash() { return entries[at].url.slice(1); }, get href() { return this.origin + entries[at].url; } };
    const win = {
      history, location, console, performance, URL, URLSearchParams, TextEncoder, TextDecoder, queueMicrotask, setTimeout, clearTimeout,
      navigator: { userAgent: "", language: "en", languages: ["en"], platform: "" }, devicePixelRatio: 1, innerWidth: 800, innerHeight: 600,
      addEventListener: (name, f) => { if (name === "popstate") popped.push(f); }, removeEventListener() {},
    };
    win.window = win.self = win.parent = win.top = win.globalThis = win;
    win.__invarBootConfig = { kept: 1 };
    if (started) keepHistory(win);
    const own = new Set(Object.getOwnPropertyNames(globalThis).filter((k) => !["document", "navigator", "fetch", "__mbhost", "__mbcore"].includes(k)));
    runInContext(readFileSync(join(bundle, "host.js"), "utf8"), createContext(new Proxy(win, {
      has: () => true,
      get: (t, k) => (k in t ? t[k] : typeof k === "symbol" ? undefined : own.has(k) ? globalThis[k] : any),
    })));
    const told = [];
    const page = new PageHistory(
      { state: () => history.state, here: () => entries[at].url, push: (s, to) => history.pushState(s, "", to), replace: (s, to) => history.replaceState(s, "", to), go: (by) => history.go(by) },
      (went) => told.push(went.go), () => entries[at].url,
    );
    // (the host started, so what hears the browser's moves is its own listener; it hears one before the page does)
    const h = win.__mbhost;
    h.run("", () => {}, () => {}, () => {}, () => {}, () => {});
    const heard = popped.length;
    popped.push(() => page.popped());
    h.setBack(() => {});
    h.backEnabled(false);
    page.place({ kind: "replace", path: "/#home", by: 0 });
    for (const path of ["/#A", "/#B", "/#C"]) {
      page.place({ kind: "push", path, by: 1 });
      // (a page over the first: something in the app takes back from A on, said once as it begins to)
      if (path === "/#A") h.backEnabled(true);
    }
    const laid = entries.length;
    history.back();
    const back = entries[at].url;
    history.forward();
    return { told, heard, laid, back, at: entries[at], config: win.__invarBootConfig };
  };
  const ours = walk(true);
  check(
    ours.heard === 1 && ours.told.join() === "-1,1" && ours.laid === 4 && ours.back === "/#B" && ours.at.url === "/#C" && ours.at.state?.sf === 3 && ours.config.kept === 1,
    `history: back then forward from C told as -1 and 1, at C again, no entry but the app's (${JSON.stringify(ours)})`,
  );
  // (the same walk with the host left to itself: it lays its own entry on at A, and again as the browser comes back to B,
  // over the way forward to C. This host.js is one the start's word is needed for, and the walk above would see it unheeded)
  const alone = walk(false);
  check(
    alone.heard === 1 && alone.laid === 5 && alone.told.join() === "-1" && alone.at.url === "/#B",
    `history: the host left to itself lays its own entry on, and the forward to C is gone (${JSON.stringify(alone)})`,
  );
}

// ---- 7. a tab's workspace: the bridge alone, over a made-up page ----
{
  const page = (search, kept) => {
    const store = new Map(kept === undefined ? [] : [[TAB_WORKSPACE_KEY, kept]]);
    const p = {
      location: { pathname: "/mbui/", search, hash: "#x" },
      history: {
        state: { s: 1 },
        calls: [],
        replaceState(state, _t, to) {
          this.calls.push([state, to]);
        },
      },
      sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
      store,
    };
    return p;
  };
  const kept = page("", "ws-k");
  check(tabWorkspaceRead(kept) === "ws-k" && kept.history.calls.length === 0, "tab: kept, no address: what the tab kept, the address untouched");
  const given = page("?a=1&workspace=ws-q&b=2", "ws-k");
  check(
    tabWorkspaceRead(given) === "ws-q" && given.store.get(TAB_WORKSPACE_KEY) === "ws-q" && given.history.calls.length === 1 &&
      given.history.calls[0][1] === "/mbui/?a=1&b=2#x" && given.history.calls[0][0]?.s === 1,
    `tab: the address's over what was kept, taken off it in place, other parameters and state kept (${JSON.stringify(given.history.calls)})`,
  );
  const alone = page("?workspace=ws-q");
  check(tabWorkspaceRead(alone) === "ws-q" && alone.history.calls[0][1] === "/mbui/#x", "tab: the address's alone leaves a clean address");
  const empty = page("?workspace=", "ws-k");
  check(tabWorkspaceRead(empty) === "ws-k" && empty.history.calls.length === 1, "tab: an empty ?workspace= taken off, what was kept read");
  const linked = page("?workspace=ws-l", "ws-old");
  tabWorkspaceRead(linked);
  tabWorkspaceForgetStale(linked);
  check(linked.store.get(TAB_WORKSPACE_KEY) === "ws-l", "tab: the sign-in page keeps the link's workspace");
  tabWorkspaceWrite("ws-l", linked);
  check(linked.store.get(TAB_WORKSPACE_KEY) === "ws-l" && !linked.store.has(TAB_WORKSPACE_LINK_KEY), "tab: shown signed in, the link taken");
  tabWorkspaceForgetStale(linked);
  check(!linked.store.has(TAB_WORKSPACE_KEY), "tab: a later sign-in page forgets what is no link's");
  const stale = page("", "ws-old");
  tabWorkspaceForgetStale(stale);
  check(!stale.store.has(TAB_WORKSPACE_KEY), "tab: an earlier session's workspace forgotten by the sign-in page");
  const none = page("");
  check(tabWorkspaceRead(none) === "", "tab: nothing kept: none (the app follows the prefs)");
  tabWorkspaceWrite("ws-z", none);
  check(none.store.get(TAB_WORKSPACE_KEY) === "ws-z", "tab: a write kept");
  tabWorkspaceWrite("", none);
  check(!none.store.has(TAB_WORKSPACE_KEY), "tab: \"\" forgets it");
  const refusing = { location: { pathname: "/", search: "" }, sessionStorage: { getItem() { throw new Error("denied"); }, setItem() { throw new Error("denied"); }, removeItem() { throw new Error("denied"); } } };
  let threw = false;
  try {
    tabWorkspaceWrite("ws", refusing);
    check(tabWorkspaceRead(refusing) === "", "tab: storage refused (a private window's): none, nothing thrown");
  } catch {
    threw = true;
  }
  check(!threw, "tab: storage refused throws nothing into the app");
  check(tabWorkspaceRead({}) === "", "tab: a page with no storage nor address: none");
  let threwStale = false;
  try {
    tabWorkspaceForgetStale(refusing);
    tabWorkspaceForgetStale({});
  } catch {
    threwStale = true;
  }
  check(!threwStale, "tab: forgetting with storage refused or none throws nothing");
}

// ---- 8. a tab signed in, reloaded on the workspace it kept: shown whatever the prefs say, never moved by the prefs
// another tab writes through the one core ----
{
  resetHost();
  const sendsBefore = core.sends.length;
  tabStore.clear();
  tabStore.set(TAB_WORKSPACE_KEY, "ws-b");
  setAddress("/mbui/", "");
  await boot();
  await drawFrames(2);
  const sent = () => core.sends.slice(sendsBefore);
  const subOf = (topic) => sent().find((s) => s.msg.subscribe?.topic === topic);
  const account = { sub: "u1", email: "lin@example.com", name: "Lin" };
  coreSays({ id: subOf("accounts").msg.id, value: [account] });
  await settle();
  await drawFrames(2);
  const ws = (id, name) => ({ id, name, stations: 1, members: 1 });
  coreSays({ id: subOf("workspaces").msg.id, value: [{ account, workspaces: [ws("ws-a", "A"), ws("ws-b", "B"), ws("ws-c", "C")], invitations: [], loaded: true }] });
  const prefsId = subOf("prefs").msg.id;
  coreSays({ id: prefsId, value: { workspace: "ws-a" } });
  await settle();
  await drawFrames(4);
  // (what the app asks of a workspace names it: its chats' scope, its lock's workspace, the core's focus)
  const chatsFor = (w) => sent().filter((s) => s.msg.subscribe?.topic === "chats" && s.msg.subscribe?.scope === w);
  const askedOf = (w) => sent().filter((s) => JSON.stringify(s.msg).includes(`"${w}"`));
  check(chatsFor("ws-b").length > 0, `reloaded tab: the kept ws-b's chats asked (${chatsFor("ws-b").length})`);
  check(askedOf("ws-a").length === 0, "reloaded tab: nothing asked of the prefs' ws-a (another tab's last)");
  check(tabStore.get(TAB_WORKSPACE_KEY) === "ws-b", "reloaded tab: still keeps ws-b");
  // another tab switches to ws-c: the shared prefs say so, this tab stays on ws-b
  coreSays({ id: prefsId, value: { workspace: "ws-c" } });
  await settle();
  await drawFrames(4);
  check(askedOf("ws-c").length === 0, "another tab's prefs (ws-c) did not move this tab: nothing asked of ws-c");
  check(tabStore.get(TAB_WORKSPACE_KEY) === "ws-b", "another tab's prefs left this tab's keeping as it was");
  check(!sent().some((s) => s.msg.call === "prefs.set" && s.msg.params?.workspace !== undefined), "this tab wrote no prefs' workspace of its own accord");
  // ---- 9. opening a chat in the web bundle (exercises chat_rich_prewarm -> hostapi::shape_detached_able) ----
  const lp = sent().findLast((s) => s.msg.call === "link.parse");
  check(lp !== undefined, "chat open: link.parse requested");
  if (lp) {
    coreSays({ id: lp.msg.id, ok: { opens: "chat", workspace: "ws-b", station: "st-1", chat: "c-1" } });
    await settle();
    await drawFrames(4);
    const chatSub = sent().findLast((s) => s.msg.subscribe?.topic === "chat");
    check(chatSub !== undefined, "chat open: subscribed to chat topic");
    if (chatSub) {
      coreSays({
        id: chatSub.msg.id,
        value: {
          title: "Test Chat",
          entries: [
            { seq: 1, role: "agent", text: "Hello **world** from web beta.", ts: 1_796_000_000_000 },
          ],
        },
      });
      await settle();
      await drawFrames(4);
      check(host.stops === 0, `chat open: Wasm instance stayed alive (host.stops=${host.stops})`);
      check(
        sent().some((s) => s.msg.call === "client.focus" && s.msg.params?.chat?.session === "c-1"),
        "chat open: sent client.focus for opened chat",
      );
      check(!wordsAsked.some((n) => n.startsWith("preview-")), "chat open: no visualization request for plain text");
      // Drive an inline HTML attachment through the app Wasm, up to host.js's iframe.
      const name = "chart.html";
      const path = "work/c-1/" + name;
      const html = "<p>Preview from a chat</p>";
      const pages = [];
      H.viewOpen = (_kind, doc) => {
        if (doc.includes(html)) pages.push(doc);
        return 1;
      };
      coreSays({
        id: chatSub.msg.id,
        value: {
          title: "Test Chat",
          messages: [{
            seq: 1, id: 1, ts: "ts1", authorKind: "agent", by: { agent: "demo", name: "Lin" },
            text: "Plan [Chart](chart.html)",
            md: [["p", ["Plan"]], ["p", [["a", ["Chart"], { href: name, path: name }]]]],
            placed: [name], attachments: [{ name, path, owner: "c-1", size: html.length }],
          }],
          inlinePreviews: { [path]: html },
        },
      });
      await drawFrames(4);
      const state = sent().find((s) => s.msg.call === "widget.state" && s.msg.params.path === path);
      check(state && wordsAsked.includes("preview-viz.txt") && !pages.length, "chat preview: fetch scripts alongside widget.state but wait for the state to open a fragment");
      if (state) coreSays({ id: state.msg.id, ok: { state: null } });
      await drawFrames(16);
      delete H.viewOpen;
      check(wordsAsked.filter((n) => n.startsWith("preview-")).join() === "preview-viz.txt", "chat preview: requested only the visualization file, once");
      const parts = previewViz().split("\u001d").slice(0, -1);
      check(pages.length === 1 && pages[0].includes("Content-Security-Policy") && parts.every((part) => pages[0].includes(part)), "chat preview: opened one frame with its CSP and all four assets");
    }
  }
}

// ---- 10. Comma look: opening rail places (Profile with quota windows, Stations, Remote, Connects, Usage, Files,
// Vault, Jobs, Archive, Board, Attention) and Settings in the real Wasm bundle without stopping the instance ----
{
  const places = [
    { id: "chats", label: "对话", kind: "chats" },
    { id: "attention", label: "待处理", kind: "chats" },
    { id: "board", label: "看板", kind: "workspace" },
    { id: "profiles", label: "Profile", kind: "workspace" },
    { id: "stations", label: "Station", kind: "workspace" },
    { id: "remote", label: "远程", kind: "workspace" },
    { id: "connects", label: "连接", kind: "workspace" },
    { id: "usage", label: "用量", kind: "workspace" },
    { id: "files", label: "文件", kind: "workspace" },
    { id: "vault", label: "密钥", kind: "workspace" },
    { id: "jobs", label: "任务", kind: "workspace" },
    { id: "archive", label: "归档", kind: "chats" },
  ];
  const account = { sub: "u1", email: "lin@example.com", name: "Lin" };
  const profileItems = [
    {
      key: "claude:acct-1",
      usable: true,
      several: false,
      usedCount: 2,
      profile: {
        id: "p1", name: "Claude Main", runtime: "claude", plan: "Max 20x", status: "ok", email: "lin@example.com",
        quota: { state: "ok", windows: [{ label: "5h", pct: 42, resetsAt: 1_796_010_000_000 }, { label: "7d", pct: 68, resetsAt: 1_796_400_000_000 }] },
      },
      members: [{ station: "ws-1/st-1", stationName: "Willow", profileId: "p1", role: "owner", usable: true }],
    },
    {
      key: "codex:acct-2",
      usable: true,
      several: true,
      usedCount: 1,
      profile: {
        id: "p2", name: "Codex Pro", runtime: "codex", plan: "Plus", status: "expired", email: "alice@example.com",
        quota: { state: "ok", windows: [{ label: "5h", pct: 92, resetsAt: 1_796_010_000_000 }] },
      },
      members: [{ station: "ws-1/st-1", stationName: "Willow", profileId: "p2", role: "shared", usable: false, status: "expired" }],
    },
  ];
  // The two usage topics, as the core sends them: every field of the struct the app reads them to (a field missing or
  // renamed is a page with nothing on it), their topic said after the value (`view`).
  const usage = {
    split: "models", only: null, wait: { reading: false, failing: [], empty: false }, empty: false,
    tiles: [{ label: "花费", value: "$12.34", change: "+5%", sub: "API 价", trend: "up" }], versus: "比前 7 天", period: "近 7 天",
    series: [{ key: "opus", name: "Opus", costText: "$12.34" }],
    daily: [{ day: "2026-10-28", label: "10/28", cost: 12.34, costText: "$12.34", calls: 42, callsText: "42 次", name: "今天", tick: "今天", shares: [1], partsText: ["$12.34"] }],
    many: false, top: 20,
    lists: [{ key: "models", title: "模型", items: [{ key: "opus", title: "Opus", sub: "", costText: "$12.34", share: 1, shareText: "100%", tokensText: "1.2M", deleted: false }], total: 1, parts: [{ key: "opus" }] }],
    notes: [], basis: "按 API 价估算", prices: null, summary: null, detailsPreparing: false,
  };
  const load = (title, peakValue, avgValue) => ({ title, peakLabel: "峰值", peakValue, avgLabel: "平均", avgValue, top: 4000, topLabel: "4", zeroLabel: "0", empty: false });
  const workload = {
    title: "负荷", station: "", stationName: "", empty: false, concurrent: load("同时运行", "3", "1.5"), cpu: load("CPU", "2.5 核", "1.1 核"), memory: load("内存", "9 GB", "7 GB"),
    series: ["Agent", "任务", "工具"], buckets: [{ at: 1_796_000_000_000, label: "10:00–12:00", tick: "10:00", agent: 1500, job: 0, task: 0, cpu: 1100, mem: 7000 }], stations: [], notes: [],
  };
  const views = new Set(["usage", "usageWorkload"]);
  const fixtureByTopic = (topic) => {
    switch (topic) {
      case "accounts": return [account];
      case "workspaces": return [{ account, workspaces: [{ id: "ws-1", name: "Acme", stations: 2, members: 2, role: "owner" }], invitations: [], loaded: true }];
      case "prefs": return { workspace: "ws-1", language: "zh", christmasRecapSeen: true, features: { commaLook: true }, railView: { places, all: { items: places.map((p) => p.id) }, by: {} } };
      case "stations": return { state: "fresh", items: [{ id: "ws-1/st-1", name: "Willow", online: true, os: "macos", arch: "arm64", version: "0.1.15298" }] };
      case "profiles": return { state: "fresh", complete: true, items: profileItems, offers: [] };
      case "profile": return profileItems[0];
      case "profilesOverview": return { state: "fresh", complete: true, pools: [], stations: [{ id: "ws-1/st-1", name: "Willow", online: true }], items: profileItems };
      case "chats": return { state: "fresh", rows: [{ station: "ws-1/st-1", session: "c-1", title: "Alpha Chat", updatedAt: 1_796_000_000_000, status: "idle" }] };
      case "connects": return { state: "fresh", items: [{ id: "conn-1", kind: "slack", name: "Team Slack", status: "connected", station: "ws-1/st-1" }] };
      case "usage": return usage;
      case "usageWorkload": return workload;
      case "vault": return { state: "fresh", stateKind: "unlocked", items: [{ id: "v1", name: "API_KEY", kind: "secret", updatedAt: 1_796_000_000_000 }] };
      case "longJobs": return { state: "fresh", items: [{ id: "j1", station: "ws-1/st-1", name: "Build web", status: "running", startedAt: 1_796_000_000_000 }] };
      case "remoteTabs": return { state: "fresh", items: [{ id: "rt-1", station: "ws-1/st-1", kind: "terminal", title: "bash — Willow" }] };
      case "remoteFolders": return { state: "fresh", folders: [{ id: "f1", name: "Work", items: [{ id: "ri-1", folder: "f1", realm: "ws-1", station: "ws-1/st-1", kind: "terminal", title: "Willow shell" }] }], items: [] };
      case "driveRoots": return { state: "fresh", items: [{ id: "ws-1/st-1", name: "Willow", kind: "station" }] };
      case "drive": return { state: "fresh", path: "/", entries: [{ name: "README.md", kind: "file", size: 1024, mtime: 1_796_000_000_000 }] };
      case "board": return { state: "fresh", columns: [{ id: "todo", title: "Todo", items: [] }] };
      default: return { state: "fresh", items: [] };
    }
  };
  const a11yNodes = new Map();
  const prevEnv = H.env;
  const prevA11yOn = H.a11yOn;
  const prevA11yTree = H.a11yTree;
  const prevCore = globalThis.__mbcore;
  const prevConsoleError = console.error;
  const commaErrors = [];
  console.error = (...args) => {
    commaErrors.push(args.map((a) => (a instanceof Error ? (a.stack || a.message) : String(a))).join(" "));
  };
  H.a11yOn = () => 1;
  H.a11yTree = (raw) => {
    for (const line of String(raw).split("\n")) {
      if (!line) continue;
      const p = line.split("\x1f");
      if (p[0] === "T" && p[1] === "1") a11yNodes.clear();
      else if (p[0] === "N") a11yNodes.set(p[1], { id: p[1], role: p[2], label: p[8] || "" });
      else if (p[0] === "R" || p[0] === "D") for (const id of p.slice(1)) a11yNodes.delete(id);
    }
  };
  globalThis.__mbcore = {
    start: () => true,
    stop() {},
    signIn: () => true,
    send(json) {
      const m = JSON.parse(json);
      if (m.subscribe) coreSays({ id: m.id, value: fixtureByTopic(m.subscribe.topic), ...(views.has(m.subscribe.topic) ? { view: m.subscribe.topic } : {}) });
      else if (m.call === "station.file") coreSays({ id: m.id, ok: {} }, new TextEncoder().encode("<p>File preview</p>"));
      else if (m.call) coreSays({ id: m.id, ok: m.call === "chats.window" ? fixtureByTopic("chats") : {} });
    },
  };
  try {
    for (const [tag, w, h] of [["wide", 1440, 900], ["medium", 900, 700]]) {
      resetHost();
      a11yNodes.clear();
      tabStore.clear();
      setAddress("/", "");
      await boot();
      const tick = async (n) => {
        for (let i = 0; i < n; i++) {
          host.clock += 16;
          if (host.frame && host.stops === 0) host.frame(w, h, 2, host.clock);
          await settle();
        }
      };
      await tick(6);
      let clicked = 0;
      let clickedProfile = false;
      let renderedClaudeMain = false;
      let usageSaid = null;
      for (const want of ["Profile", "Station", "远程", "连接", "用量", "文件", "密钥", "任务", "归档", "看板", "待处理", "设置"]) {
        const node = [...a11yNodes.values()].find((n) => (n.role === "Button" || n.role === "Link" || n.role === "Tab") && n.label === want);
        if (!node) continue;
        H.post("a11y", JSON.stringify({ op: "press", action: "activate", id: Number(node.id) }));
        await tick(5);
        clicked++;
        if (want === "Profile") {
          clickedProfile = true;
          renderedClaudeMain = [...a11yNodes.values()].some((n) => n.label.includes("Claude Main"));
        }
        if (want === "用量") usageSaid = [...a11yNodes.values()].map((n) => n.label).filter(Boolean);
        if (host.stops > 0) break;
      }
      const uiFaults = host.logs.filter((l) => l.startsWith("ui fault:"));
      check(clickedProfile && renderedClaudeMain, `comma Wasm smoke (${tag}): clicked Profile and rendered Claude Main quota row`);
      check(usageSaid?.some((l) => l.includes("$12.34")) && usageSaid.some((l) => l.includes("2.5 核")), `comma Wasm smoke (${tag}): the usage page says its cost and its stations' load`);
      const unread = host.logs.filter((l) => l.startsWith("view unread:"));
      check(unread.length === 0, `comma Wasm smoke (${tag}): every struct the core sent was read${unread.length ? " (got " + unread.join("; ") + ")" : ""}`);
      check(clicked >= 10, `comma Wasm smoke (${tag}): visited ${clicked} rail places & settings`);
      check(uiFaults.length === 0, `comma Wasm smoke (${tag}): 0 ui faults in host.logs${uiFaults.length ? " (got " + uiFaults.join("; ") + ")" : ""}`);
      check(host.stops === 0 && commaErrors.length === 0, `comma Wasm smoke (${tag}): 0 stops and 0 errors (stops=${host.stops}${commaErrors.length ? ", err=" + commaErrors[0].split("\n")[0] : ""})`);
    }

    // A PreviewFile must wait for the visualization file before opening its site frame.
    resetHost();
    a11yNodes.clear();
    tabStore.clear();
    host.said.clear();
    const previewFile = { station: "ws-1/st-1", key: "c-1", path: "work/c-1/chart.html", name: "chart.html" };
    H.env = (key) => key === "INVAR_WINDOW" ? JSON.stringify({ previewFile }) : prevEnv(key);
    const frames = [];
    H.viewOpen = (kind) => frames.push(kind);
    let requests = 0;
    const fetchImpl = async (url) => {
      if (!new URL(url).pathname.endsWith("/preview-viz.txt")) return wordsFetch(url);
      requests++;
      if (requests === 1) throw new TypeError("offline");
      if (requests === 2) return new Response(null, { status: 503 });
      if (requests === 3) return new Response("another build");
      return wordsFetch(url);
    };
    await bootStillfail({ wasmBytes, wordsLang: "zh", fetchImpl });
    for (const [attempt, failure] of [[1, "offline"], [2, "503"], [3, "stale"]]) {
      await drawFrames(16);
      // Each error gives the retry button a new id. Activate the current one.
      const retry = [...a11yNodes.values()].findLast((n) => n.role === "Button" && n.label === "重试");
      const text = [...host.said].join("");
      check(requests === attempt && !frames.length && retry && text.includes("无法读取"), `PreviewFile: ${failure} offers retry without opening a frame`);
      check(text.includes("刷新以更新") === (failure === "stale"), `PreviewFile: only changed bytes offer reload (${failure})`);
      if (!retry) break;
      H.post("a11y", JSON.stringify({ op: "press", action: "activate", id: Number(retry.id) }));
    }
    await drawFrames(16);
    check(requests === 4 && frames.length === 1 && frames[0] === 3 && host.stops === 0 && !commaErrors.length, "PreviewFile: a successful retry opens exactly one site frame");
  } finally {
    H.env = prevEnv;
    delete H.viewOpen;
    H.a11yOn = prevA11yOn;
    H.a11yTree = prevA11yTree;
    globalThis.__mbcore = prevCore;
    console.error = prevConsoleError;
  }
}

// ---- 11. the words: only the language it opens in is fetched and said from the first frame; another chosen is said
// once its file came, all at once, what was said standing meanwhile, and a network that is not there told ----
{
  // (the words expected are the bundle's own, held to the catalog by gen-carried.mjs --check: the jobs that run this
  // have no catalog)
  const wordOf = (lang, key) => {
    const [keys, said] = readFileSync(join(bundle, `words-${lang}.txt`), "utf8").split("\u{1d}").map((part) => part.split("\u{1e}"));
    const at = keys.indexOf(key);
    if (at < 0) throw new Error(`words-${lang}.txt: no ${key}`);
    return said[at];
  };
  const { LANGS } = await import(pathToFileURL(join(bundle, "words.mjs")).href);
  check(LANGS.every((lang) => wordOf(lang, "core-logic.refs.untitled")), "words: each language supplies the title for an empty chat reference");
  const button = (lang) => wordOf(lang, "android-misc.signIn.google");
  const newChat = wordOf("ja", "core-views.new_chat");
  const failed = wordOf("en", "web-pages.appearance.language.failed").replace("{language}", "日本語");
  const heard = new Set();
  const prevNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const online = (is) => {
    wordsDown = !is;
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: is, language: "en-GB" } });
    if (is) for (const f of [...heard]) f();
  };
  globalThis.addEventListener = (name, f) => { if (name === "online") heard.add(f); };
  globalThis.removeEventListener = (_name, f) => heard.delete(f);
  const words = new Map();
  globalThis.localStorage = { getItem: (k) => words.get(k) ?? null, setItem: (k, v) => words.set(k, String(v)), removeItem: (k) => words.delete(k) };
  // (what is drawn from here on: a word changed is shaped again)
  const drawn = async (n) => {
    host.said.clear();
    await drawFrames(n);
    return [...host.said].join("\n");
  };
  const rawKeys = () => [...host.said].filter((s) => /^(web|core|desktop|android|common|share)[\w-]*\.[\w-]+(\.[\w-]+)*$/.test(s));
  try {
    online(true);
    resetHost();
    tabStore.clear();
    setAddress("/", "");
    host.said.clear();
    wordsAsked.length = 0;
    const from = core.sends.length;
    lastBoot = await bootStillfail({ wasmBytes, wordsUrl: (l) => `https://app.example/mbui/words-${l}.txt`, fetchImpl: wordsFetch, print: (s) => printed.push(String(s)), eprint: (s) => printed.push(String(s)) });
    check(wordsAsked.join() === "words-en.txt", `words: a browser in British English fetches English alone (${wordsAsked})`);
    const subOf = (topic) => core.sends.slice(from).find((s) => s.msg.subscribe?.topic === topic);
    await drawFrames(1);
    coreSays({ id: subOf("accounts").msg.id, value: [] });
    await settle();
    await drawFrames(4);
    check([...host.said].join("\n").includes(button("en")), `words: the sign-in page in English before the core says a language (${button("en")})`);
    check(rawKeys().length === 0, `words: no key drawn for words (${rawKeys().slice(0, 5)})`);
    // (signed in, where a language is chosen: the workspace's own page)
    const account = { sub: "u1", email: "lin@example.com", name: "Lin" };
    const prefsId = subOf("prefs").msg.id;
    const speaks = (lang) => coreSays({ id: prefsId, value: { workspace: "ws-a", lang, language: lang } });
    coreSays({ id: subOf("accounts").msg.id, value: [account] });
    coreSays({ id: subOf("workspaces").msg.id, value: [{ account, workspaces: [{ id: "ws-a", name: "A", stations: 1, members: 1 }], invitations: [], loaded: true }] });
    speaks("en");
    await settle();
    await drawFrames(12);
    online(false);
    speaks("ja");
    await settle();
    const down = await drawn(12);
    check(wordsAsked.join() === "words-en.txt,words-ja.txt", `words: Japanese chosen, its file asked once (${wordsAsked})`);
    check(!/[\u3040-\u30ff]/.test(down.replaceAll("日本語", "")) && rawKeys().length === 0, "words: offline, the page stays in English");
    check(down.replace(/\s+/g, " ").includes(failed.slice(0, 24)), `words: offline, the person is told (${JSON.stringify(down.slice(0, 200))})`);
    check(!words.has("stillfail.words"), "words: a language that has not come is not what the next start opens in");
    online(true);
    for (let i = 0; i < 5; i++) await settle();
    const up = await drawn(12);
    check(up.includes(newChat), "words: online again, the page in Japanese by itself");
    check(rawKeys().length === 0, `words: no key drawn for words in Japanese (${rawKeys().slice(0, 5)})`);
    check(words.get("stillfail.words") === "ja", "words: the next start opens in Japanese");
    const asked = wordsAsked.length;
    speaks("en");
    await settle();
    await drawn(12);
    check(wordsAsked.length === asked && words.get("stillfail.words") === "en", "words: back to English, nothing fetched again");
    check(![...host.said].some((w) => /[\u3040-\u30ff]/.test(w)), "words: back to English, nothing new drawn in Japanese");
    check(host.stops === 0, `words: the instance stayed alive (host.stops=${host.stops})`);
  } finally {
    if (prevNavigator) Object.defineProperty(globalThis, "navigator", prevNavigator);
    else delete globalThis.navigator;
    delete globalThis.addEventListener;
    delete globalThis.removeEventListener;
    delete globalThis.localStorage;
  }
}

console.log("app -> core:\n  " + core.sends.map((s) => JSON.stringify(s.msg) + (s.bytes ? ` +${s.bytes.length} B` : "")).join("\n  "));
if (unknownCalls.size) console.log("host calls the in-memory host answers 0:", [...unknownCalls].sort().join(" "));
if (printed.length) console.log("printed:\n  " + printed.slice(0, 20).join("\n  "));
console.log(failures ? `FAILED: ${failures}` : "PASS");
process.exit(failures ? 1 : 0);
