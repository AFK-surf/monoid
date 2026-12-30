// still.fail's service worker: pushes, drive streaming (`/__drive/<token>`), and immutable built-asset caching
// (`/mbui/*?b=...` and hashed `/assets/*`). HTML documents are never intercepted or cached so WebKit bfcache
// keeps `cache-control: no-store`.
// The source of web/public/sw.js, which `node scripts/build-sw.mjs` makes from it, the SFDELTA1 decoder invar ships
// (web/vendor/invar-wasm-delta.mjs) and the push words' renderer (./push-notice.ts, with the two modules it imports),
// each inlined there so the worker stays a classic script.
import { applyWasmDelta, DEFAULT_MAX_OUTPUT, DEFAULT_STALL_TIMEOUT_MS } from "../vendor/invar-wasm-delta.mjs";
import { langOf, pushBody, pushWordsComplete } from "./push-notice.ts";

const ASSET_CACHE_PREFIX = "stillfail-assets-";
const ASSET_CACHE = "stillfail-assets-v1";
const VITE_ASSET = /^(\/assets\/[\w.-]+)-[\w-]{8}(\.(?:m?js|css|wasm|woff2?|ttf|png|svg|webp))$/;
// Only these files have published deltas. Cold downloads do not advance the boot screen.
const WASM_DELTAS = new Map([
  ["core", "core"], ["core.hot", "core"], ["core.cold", null],
  ["stillfail_web", "app"], ["stillfail_web.hot", "app"], ["stillfail_web.cold", null],
].map(([name, channel]) => [`/mbui/${name}.wasm`, { name, channel }]));
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PROGRESS_CHANNEL = "stillfail-boot-progress";
// Older pages show every message on the boot channel. Cold transfers only reset the header timeout.
const COLD_CHANNEL = "stillfail-cold-progress";
const PROGRESS_MIN_BYTES = 32 * 1024;
const PROGRESS_MIN_MS = 200;
// (not named as the assets' caches are: activate lets go of those it does not know)
const PUSH_WORDS_CACHE = "stillfail-push-words-v1";
/** How long the words a push is said in are waited for before the cloud's own text is shown (a deadline, not a poll). */
const PUSH_WORDS_MS = 2000;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  try {
    if (typeof caches !== "undefined") {
      const keys = await caches.keys();
      await Promise.all(keys
        .filter((k) => k.startsWith(ASSET_CACHE_PREFIX) && k !== ASSET_CACHE)
        .map((k) => caches.delete(k)));
    }
  } catch {
    // Cache Storage unavailable (private mode / quota): fail open.
  }
  await self.clients.claim();
})()));

/**
 * How long a page is given to say it takes a notice (src/app/core.ts answers as soon as its app runs): one that says
 * nothing (the sign-in page, a page whose app has not started, one frozen) is not the app's.
 */
const NOTICE_ANSWER_MS = 1000;

/** Asks a page of this origin `message` about a notice: its answer, or null when it gave none in NOTICE_ANSWER_MS. */
function noticeAsk(page, message) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(null), NOTICE_ANSWER_MS);
    channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event.data ?? null); };
    try {
      page.postMessage(message, [channel.port2]);
    } catch {
      clearTimeout(timer);
      resolve(null);
    }
  });
}

/** The words object a `/push-words/<lang>.json` answer holds, or null where it is not one or lacks the cloud's wrapper words. */
async function pushWordsRead(res) {
  try {
    const words = await res.json();
    return pushWordsComplete(words) ? words : null;
  } catch {
    return null;
  }
}

/** The catalog words of `lang` a push is said from: the build's, kept for when the device is offline; null if neither. */
async function pushWordsOf(lang) {
  const path = `/push-words/${lang}.json`;
  let cache = null;
  try {
    cache = typeof caches === "undefined" ? null : await caches.open(PUSH_WORDS_CACHE);
  } catch {
    // Cache Storage unavailable (private mode / quota): fail open.
  }
  try {
    const res = await fetch(path, { cache: "no-cache", signal: AbortSignal.timeout(PUSH_WORDS_MS) });
    if (res.ok && /json/i.test(res.headers.get("content-type") ?? "")) {
      const kept = res.clone();
      const words = await pushWordsRead(res);
      if (words) {
        await cache?.put(path, kept).catch(() => undefined);
        return words;
      }
    }
  } catch {
    // offline, late, or no words there: the kept ones
  }
  try {
    const hit = await cache?.match(path);
    return hit ? await pushWordsRead(hit) : null;
  } catch {
    return null;
  }
}

/**
 * What a notice of the station's own says in this reader's language, from the code the cloud forwarded beside its text
 * (cloud/src/push.ts `withCode`): null where it cannot be said, and the notice's own text is shown.
 */
async function localized(notice) {
  if (typeof notice.noticeCode !== "string" || (notice.kind !== "block" && notice.kind !== "failed")) return null;
  const lang = langOf(typeof notice.lang === "string" && notice.lang !== "" ? notice.lang : navigator.language);
  const words = await pushWordsOf(lang);
  return words ? pushBody(notice.kind, notice.noticeCode, words, lang, self.location.origin) : null;
}

/** Whether this worker runs on Apple WebKit (Safari / iOS Home Screen PWA), where `userVisibleOnly` has no
 *  foreground-window exemption and silent pushes revoke the subscription after three strikes. */
function isAppleWebKit() {
  const ua = typeof navigator === "object" && navigator ? navigator.userAgent : "";
  if (typeof ua !== "string" || !ua.includes("AppleWebKit")) return false;
  return !/\b(?:(?:Headless)?Chrome|Chromium|EdgA?|OPR|Firefox|Android)\b/.test(ua);
}

/** Whether the current push subscription uses Apple Push Service (`*.push.apple.com`). */
async function isApplePushSubscription() {
  try {
    const sub = await self.registration?.pushManager?.getSubscription?.();
    if (!sub || typeof sub.endpoint !== "string") return false;
    const host = new URL(sub.endpoint).hostname.toLowerCase();
    return host === "push.apple.com" || host.endsWith(".push.apple.com");
  } catch {
    return false;
  }
}

async function requiresVisibleNotification() {
  return isAppleWebKit() || await isApplePushSubscription();
}

async function fetchVapidKey() {
  try {
    const res = await fetch("/v1/push/key", { cache: "no-cache", signal: AbortSignal.timeout(PUSH_WORDS_MS) });
    if (!res.ok) return null;
    const data = await res.json();
    if (typeof data?.vapid !== "string" || data.vapid === "") return null;
    const padded = data.vapid.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(data.vapid.length / 4) * 4, "=");
    return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

// The web pages (cloud/src/web.ts WEB_PAGES), admin console and API responses such as sign-in confirmations never boot the app.
const NON_APP_PAGE = /^\/(?:login|auth\/callback|slack\/installed|l4es\/connected|vault\/oauth|connect\/station|connect\/comma|web(?:\.html)?|v1(?:\/.*)?|admin(?:\/.*)?|w\/[^/]+\/s\/[^/]+\/services\/[^/]+)\/?$/;
// The static pages in web/public and web/public/en have no app to receive a notification click.
const STATIC_PAGE = /^\/(?:en\/)?(?:privacy|support|terms|trademark)(?:\.html)?\/?$/;

function isAppPageUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl === "") return false;
  try {
    const url = new URL(rawUrl, self.location.origin);
    if (url.origin !== self.location.origin || NON_APP_PAGE.test(url.pathname) || STATIC_PAGE.test(url.pathname)) return false;
    // Only /join with a key shows the standalone monoid.link page (src/app/link-handoff.ts planJoin).
    return !(url.pathname === "/join" && url.hash.length > 1);
  } catch {
    return false;
  }
}

self.addEventListener("push", (event) => {
  let notice = null;
  try { notice = event.data?.json() ?? null; } catch { /* not ours */ }
  if (!notice || notice.type !== "notice") return;
  event.waitUntil((async () => {
    if (!(await requiresVisibleNotification())) {
      const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      // (shown by a page of the app looked at, which shows its notices itself: only one whose app says so)
      const looked = pages.filter((page) => page.visibilityState === "visible");
      const answers = await Promise.all(looked.map((page) => noticeAsk(page, { stillfailShowing: 1 })));
      if (answers.some((answer) => answer?.showing === true)) return;
    }
    const body = (await localized(notice).catch(() => null)) ?? notice.body;
    await self.registration.showNotification(notice.title, { body, tag: notice.tag, icon: "/icon-192.png", data: { url: notice.url } });
  })());
});

self.addEventListener("pushsubscriptionchange", (event) => {
  event.waitUntil((async () => {
    let subscription = event.newSubscription ?? null;
    if (!subscription && self.registration?.pushManager?.subscribe) {
      const applicationServerKey = event.oldSubscription?.options?.applicationServerKey ?? await fetchVapidKey();
      if (applicationServerKey) {
        try {
          subscription = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
        } catch {
          subscription = null;
        }
      }
    }
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const token = subscription && typeof subscription.toJSON === "function" ? JSON.stringify(subscription.toJSON()) : null;
    for (const page of pages) {
      try {
        page.postMessage({ stillfailPushChanged: 1, ...(token ? { token } : {}) });
      } catch {
        // Ignore closed or unreachable client.
      }
    }
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = event.notification.data?.url ?? "/";
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // Focus an existing app window immediately without waiting for a MessageChannel reply first: backgrounded or
    // frozen mobile PWAs cannot execute JS to answer until focus() wakes them, and waiting 1000ms falls through
    // to openWindow() and cold-reboots Wasm + OPFS. Non-app standalone pages are skipped by URL.
    const appPages = pages.filter((page) => isAppPageUrl(page.url));
    const focused = appPages.filter((p) => p.focused);
    const visible = appPages.filter((p) => !p.focused && p.visibilityState === "visible");
    const hidden = appPages.filter((p) => !p.focused && p.visibilityState !== "visible");
    const candidates = [...focused, ...visible, ...hidden];
    for (const page of candidates) {
      // Chromium consumes the click's window interaction even if focus fails.
      const live = await self.clients.get(page.id);
      if (!live) continue;
      const target = await live.focus().catch(() => self.clients.get(page.id));
      if (!target) continue;
      target.postMessage({ stillfailNavigate: path });
      return;
    }
    await self.clients.openWindow(path);
  })());
});

/** How much of a file one answer's part asks the page for. */
const DRIVE_PART = 1024 * 1024;
/**
 * The most one answer gives: a player asking for all the rest (`bytes=N-`, as Safari does and keeps reading) is given a
 * window of it, and asks again from where it ends as it needs more, so what is read is about what is played.
 */
const DRIVE_WINDOW = 4 * 1024 * 1024;

// A page asks whether this worker streams the drive (one from before it does not answer): it does.
// After a new build boots cleanly, the page sends `{ stillfailBuild }` so older `?b=` entries can be evicted safely.
self.addEventListener("message", (event) => {
  if (event.data?.stillfailDriveHello && event.ports[0]) {
    event.ports[0].postMessage({ drive: 1 });
    return;
  }
  const activeBuild = event.data?.stillfailBuild;
  const warmUrls = event.data?.warmUrls;
  if (typeof activeBuild === "string" && activeBuild !== "") {
    const prune = (async () => {
      try {
        if (typeof caches === "undefined") return;
        const cache = await caches.open(ASSET_CACHE);
        if (Array.isArray(warmUrls)) {
          for (const rawUrl of warmUrls) {
            if (typeof rawUrl !== "string" || rawUrl === "") continue;
            try {
              const warmUrl = new URL(rawUrl, self.location.origin);
              if (warmUrl.origin !== self.location.origin) continue;
              if (!isImmutableAsset({ method: "GET", mode: "same-origin" }, warmUrl)) continue;
              const warmKey = assetCacheKey(warmUrl);
              if (await cache.match(warmKey)) continue;
              const cached = await fetch(warmUrl.href, { cache: "only-if-cached", mode: "same-origin" });
              if (isCacheableAssetResponse(cached, warmUrl) && await verifyWasmForCache(cached, warmUrl)) {
                await cache.put(warmKey, cached);
              }
            } catch {
              // Not in HTTP cache or refused: never trigger a network fetch.
            }
          }
        }
        const entries = await cache.keys();
        const byPath = new Map();
        for (const req of entries) {
          const entryUrl = new URL(req.url);
          if (entryUrl.origin !== self.location.origin || !entryUrl.pathname.startsWith("/mbui/")) continue;
          let group = byPath.get(entryUrl.pathname);
          if (!group) {
            group = [];
            byPath.set(entryUrl.pathname, group);
          }
          group.push({ req, build: entryUrl.searchParams.get("b") });
        }
        const toDelete = [];
        for (const [pathname, group] of byPath) {
          const hasActive = group.some((item) => item.build === activeBuild);
          const stale = group.filter((item) => item.build !== activeBuild);
          if (WASM_DELTAS.has(pathname)) {
            toDelete.push(...oldWasmVersions(group, activeBuild));
          } else if (hasActive) {
            for (const item of stale) toDelete.push(item.req);
          } else if (stale.length > 1) {
            for (const item of stale.slice(0, stale.length - 1)) toDelete.push(item.req);
          }
        }
        await Promise.all(toDelete.map((req) => cache.delete(req)));
      } catch {
        // Cache Storage unavailable: fail open.
      }
    })();
    if (typeof event.waitUntil === "function") event.waitUntil(prune);
    else void prune;
  }
});

function isImmutableAsset(request, url) {
  if (request.method !== "GET" || request.mode === "navigate") return false;
  if (request.headers && request.headers.has("range")) return false;
  if (url.origin !== self.location.origin || url.pathname.startsWith("/__drive/")) return false;
  const appVersioned = url.pathname.startsWith("/mbui/") && !url.pathname.endsWith(".br") && Boolean(url.searchParams.get("b"));
  return appVersioned || VITE_ASSET.test(url.pathname);
}

function assetCacheKey(url) {
  if (!url.searchParams.has("r")) return url.href;
  const clean = new URL(url.href);
  clean.searchParams.delete("r");
  return clean.href;
}

// Keep the active build and the newest other build, or the two newest before the active one arrives.
function oldWasmVersions(group, activeBuild) {
  const keep = new Map();
  for (const item of group) {
    if (item.build === activeBuild) keep.set(activeBuild, item);
  }
  for (let i = group.length - 1; i >= 0 && keep.size < 2; i--) {
    const item = group[i];
    if (!keep.has(item.build)) keep.set(item.build, item);
  }
  return group.filter(item => keep.get(item.build) !== item).map(item => item.req);
}

// A cold part can arrive long after stillfailBuild. Bound its cache on every write too.
async function putWasm(cache, url, key, response) {
  await cache.put(key, response);
  const group = [];
  for (const req of await cache.keys()) {
    const entry = new URL(req.url);
    if (entry.origin === url.origin && entry.pathname === url.pathname) {
      group.push({ req, build: entry.searchParams.get("b") });
    }
  }
  await Promise.all(oldWasmVersions(group, url.searchParams.get("b")).map(req => cache.delete(req)));
}

function matchesAssetMime(pathname, mime) {
  if (pathname.endsWith(".wasm")) return mime === "application/wasm";
  if (pathname.endsWith(".js") || pathname.endsWith(".mjs")) {
    return mime === "text/javascript"
      || mime === "application/javascript"
      || mime === "text/ecmascript"
      || mime === "application/ecmascript";
  }
  if (pathname.endsWith(".css")) return mime === "text/css";
  // (the app's words, a file a language)
  if (pathname.endsWith(".txt")) return mime === "text/plain";
  if (pathname.endsWith(".woff2") || pathname.endsWith(".woff") || pathname.endsWith(".ttf")) {
    return mime.startsWith("font/")
      || mime === "application/font-woff"
      || mime === "application/font-woff2"
      || mime === "application/x-font-ttf"
      || mime === "application/octet-stream";
  }
  if (pathname.endsWith(".png") || pathname.endsWith(".svg") || pathname.endsWith(".webp")) {
    return mime.startsWith("image/");
  }
  return false;
}

function isCacheableAssetResponse(response, url) {
  if (!response || !response.ok || response.status !== 200 || response.type !== "basic" || response.redirected) {
    return false;
  }
  if (/\bno-store\b/i.test(response.headers.get("cache-control") || "")) return false;
  const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  return matchesAssetMime(url.pathname, mime);
}

function bytesToHex(bytes) {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

function makeWasmResponse(bytes) {
  return new Response(bytes, {
    status: 200,
    headers: {
      "content-type": "application/wasm",
      "content-length": String(bytes.byteLength),
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}

async function verifyWasmForCache(response, url) {
  if (!WASM_DELTAS.has(url.pathname)) return true;
  const expected = url.searchParams.get("h");
  if (typeof expected !== "string" || !SHA256_HEX.test(expected)) return true;
  if (typeof crypto === "undefined" || !crypto.subtle) return true;
  try {
    const bytes = new Uint8Array(await response.clone().arrayBuffer());
    return (await sha256Hex(bytes)) === expected;
  } catch {
    return false;
  }
}

async function readDeltaBytesWithStall(deltaRes, progressMeta, arm, disarm, signal) {
  if (!deltaRes.body) {
    const bytes = new Uint8Array(await deltaRes.arrayBuffer());
    disarm();
    return bytes;
  }
  const rawLen = deltaRes.headers.has("content-encoding") ? null : deltaRes.headers.get("content-length");
  const total = rawLen !== null && /^\d+$/.test(rawLen) ? Number(rawLen) : undefined;
  let bc = null;
  try {
    if (typeof BroadcastChannel === "function") bc = new BroadcastChannel(progressMeta.channel ? PROGRESS_CHANNEL : COLD_CHANNEL);
  } catch {
    bc = null;
  }
  const reader = deltaRes.body.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const chunks = [];
  let loaded = 0;
  let lastSentBytes = 0;
  let lastSentAt = 0;
  const emitProgress = (force) => {
    if (!bc || loaded <= 0) return;
    const now = Date.now();
    if (!force && loaded - lastSentBytes < PROGRESS_MIN_BYTES && now - lastSentAt < PROGRESS_MIN_MS) return;
    lastSentBytes = loaded;
    lastSentAt = now;
    try {
      if (progressMeta.channel) bc.postMessage(total !== undefined ? { ...progressMeta, loaded, total } : { ...progressMeta, loaded });
      else bc.postMessage({ url: progressMeta.url, loaded });
    } catch {
      // Ignore closed/unavailable channel.
    }
  };
  try {
    for (;;) {
      arm();
      const { value, done } = await reader.read();
      if (done) break;
      if (signal?.aborted) throw new Error("delta download aborted");
      chunks.push(value);
      loaded += value.byteLength;
      arm();
      emitProgress(false);
    }
    disarm();
    if (loaded > lastSentBytes) emitProgress(true);
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(loaded);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  } catch (err) {
    disarm();
    void reader.cancel().catch(() => {});
    throw err;
  } finally {
    signal?.removeEventListener?.("abort", onAbort);
    try { bc?.close(); } catch {}
  }
}

async function tryWasmDelta(event, cache, url, key) {
  const part = WASM_DELTAS.get(url.pathname);
  if (!part) return null;
  if (event.request?.signal?.aborted) return null;
  const toSha = url.searchParams.get("h");
  if (typeof toSha !== "string" || !SHA256_HEX.test(toSha)) return null;
  if (typeof crypto === "undefined" || !crypto.subtle) return null;
  try {
    const entries = await cache.keys();
    let withHash = null;
    let withoutHash = null;
    for (let i = entries.length - 1; i >= 0; i--) {
      const req = entries[i];
      const entryUrl = new URL(req.url);
      if (entryUrl.origin !== url.origin || entryUrl.pathname !== url.pathname || entryUrl.href === key) continue;
      const h = entryUrl.searchParams.get("h");
      if (typeof h === "string" && SHA256_HEX.test(h)) {
        if (h === toSha) {
          withHash = { req, hash: h };
          break;
        }
        withHash ??= { req, hash: h };
      } else if (!withoutHash) withoutHash = { req, hash: null };
    }
    const candidate = withHash ?? withoutHash;
    if (!candidate) return null;
    const oldResp = await cache.match(candidate.req);
    if (!oldResp) return null;
    const oldBytes = new Uint8Array(await oldResp.arrayBuffer());
    let verifiedOldSha = null;
    const fromSha = candidate.hash ?? (verifiedOldSha = await sha256Hex(oldBytes));
    // Path A: unchanged WASM across deploys — verify cached bytes and reuse with zero network transfer.
    if (fromSha === toSha) {
      const actualSha = verifiedOldSha ?? (await sha256Hex(oldBytes));
      if (actualSha !== toSha) return null;
      const reused = makeWasmResponse(oldBytes);
      const copy = reused.clone();
      const store = putWasm(cache, url, key, copy).catch(() => {});
      if (typeof event.waitUntil === "function") event.waitUntil(store);
      else void store;
      return reused;
    }
    // Path B: fetch SFDELTA1 patch from /releases/web-deltas/ with a per-chunk stall timeout and reconstruct + verify SHA-256.
    if (typeof DecompressionStream !== "function") return null;
    const progressMeta = { channel: part.channel, url: key, build: url.searchParams.get("b") || "", delta: true };
    const deltaUrl = `${url.origin}/releases/web-deltas/${part.name}-${fromSha.slice(0, 16)}-to-${toSha.slice(0, 16)}.delta`;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let stallTimer = 0;
    const disarm = () => {
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = 0;
      }
    };
    const arm = () => {
      disarm();
      if (controller) {
        stallTimer = setTimeout(() => controller.abort(new Error("delta stalled")), DEFAULT_STALL_TIMEOUT_MS);
      }
    };
    const reqSignal = event.request?.signal;
    const onReqAbort = () => controller?.abort();
    reqSignal?.addEventListener?.("abort", onReqAbort, { once: true });
    let deltaBytes;
    try {
      arm();
      const deltaRes = await fetch(deltaUrl, controller ? { signal: controller.signal } : undefined);
      if (!deltaRes || !deltaRes.ok || deltaRes.status !== 200 || deltaRes.type !== "basic" || deltaRes.redirected) {
        disarm();
        void deltaRes?.body?.cancel?.().catch(() => {});
        return null;
      }
      deltaBytes = await readDeltaBytesWithStall(deltaRes, progressMeta, arm, disarm, controller?.signal);
    } finally {
      disarm();
      reqSignal?.removeEventListener?.("abort", onReqAbort);
    }
    // (checks the base, the path table, the inflation budget and the output's SHA-256 against `h=`)
    const reconstructed = await applyWasmDelta(oldBytes, deltaBytes, { expectedSha256: toSha, maxOutputBytes: DEFAULT_MAX_OUTPUT });
    const wasmRes = makeWasmResponse(reconstructed);
    const copy = wasmRes.clone();
    const store = putWasm(cache, url, key, copy).catch(() => {});
    if (typeof event.waitUntil === "function") event.waitUntil(store);
    else void store;
    if (!part.channel) return wasmRes;
    try {
      const bc = new BroadcastChannel(PROGRESS_CHANNEL);
      try {
        const size = reconstructed.byteLength;
        bc.postMessage({ ...progressMeta, loaded: size, total: size, deltaReady: true });
      } finally {
        bc.close();
      }
    } catch {}
    return wasmRes;
  } catch {
    return null;
  }
}

async function assetAnswer(event, url) {
  const key = assetCacheKey(url);
  const part = WASM_DELTAS.get(url.pathname);
  const isRetry = url.searchParams.has("r") || (part?.name.includes(".") && event.request.cache === "reload");
  let cache = null;
  try {
    if (typeof caches !== "undefined") {
      cache = await caches.open(ASSET_CACHE);
      if (!isRetry) {
        const hit = await cache.match(key);
        if (hit) return hit;
      }
    }
  } catch {
    cache = null;
  }
  if (!isRetry && cache) {
    const patched = await tryWasmDelta(event, cache, url, key);
    if (patched) return patched;
  }
  const response = await fetch(event.request);
  if (cache && isCacheableAssetResponse(response, url)) {
    const copy = response.clone();
    const store = (async () => {
      try {
        if (!(await verifyWasmForCache(copy, url))) return;
        if (part) return await putWasm(cache, url, key, copy);
        await cache.put(key, copy);
        const assetMatch = VITE_ASSET.exec(url.pathname);
        if (assetMatch) {
          const entries = await cache.keys();
          const sameAsset = entries.filter((req) => {
            const entryUrl = new URL(req.url);
            if (entryUrl.origin !== url.origin || entryUrl.href === key) return false;
            const prev = VITE_ASSET.exec(entryUrl.pathname);
            return prev !== null && prev[1] === assetMatch[1] && prev[2] === assetMatch[2];
          });
          // Retain the 2 newest hashes (current + 1 prior) so concurrent tabs across a deploy do not evict each other.
          if (sameAsset.length > 1) {
            await Promise.all(sameAsset.slice(0, sameAsset.length - 1).map((req) => cache.delete(req)));
          }
        }
      } catch {
        // Quota or transient Cache Storage error: fail open.
      }
    })();
    if (typeof event.waitUntil === "function") event.waitUntil(store);
    else void store;
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/__drive/")) {
    event.respondWith(driveAnswer(event, url));
    return;
  }
  if (!isImmutableAsset(event.request, url)) return;
  event.respondWith(assetAnswer(event, url));
});

/** Asks a page for a part of what it opened: its answer, or `unknown` when it is not that page's. */
function askPage(page, message) {
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const finish = (answer) => {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      channel.port1.close();
      resolve(answer);
    };
    const timer = setTimeout(() => finish({ error: "timeout" }), 60_000);
    channel.port1.onmessage = (event) => finish(event.data ?? { unknown: true });
    try {
      page.postMessage({ stillfailDrive: 1, ...message }, [channel.port2]);
    } catch {
      channel.port2.close();
      finish({ unknown: true });
    }
  });
}

/** The page that opened `token` (the one asking, else any of the app's) answers for its bytes. */
async function ask(clientId, message) {
  const own = clientId ? await self.clients.get(clientId) : null;
  if (own) {
    const answer = await askPage(own, message);
    if (answer && !answer.unknown) return answer;
  }
  const pages = await self.clients.matchAll({ type: "window" });
  for (const page of pages) {
    if (page === own || (own && page.id !== undefined && page.id === own.id)) continue;
    const answer = await askPage(page, message);
    if (answer && !answer.unknown) return answer;
  }
  return { error: "gone" };
}

/** A 206 with the range asked for (all of it, 200, when none was), its bytes asked for as they are read. */
async function driveAnswer(event, url) {
  const token = url.pathname.slice("/__drive/".length);
  const rawTotal = url.searchParams.get("n");
  const total = rawTotal !== null && /^\d+$/.test(rawTotal) ? Number(rawTotal) : NaN;
  const type = url.searchParams.get("t") || "application/octet-stream";
  const clientId = event.clientId || event.resultingClientId;
  if (!Number.isSafeInteger(total) || total < 0) return new Response(null, { status: 400 });
  const range = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/.exec(event.request.headers.get("range") || "");
  let start = 0;
  let end = total - 1;
  if (range) {
    if (range[3] !== undefined) start = Math.max(0, total - Number(range[3]));
    else {
      start = Number(range[1]);
      if (range[2] !== "") end = Math.min(Number(range[2]), total - 1);
    }
    if (start >= total || start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${total}` } });
    end = Math.min(end, start + DRIVE_WINDOW - 1);
  }
  let at = start;
  let stopped = false;
  const body = new ReadableStream({
    async pull(controller) {
      if (stopped) return;
      if (at > end) { controller.close(); return; }
      const got = await ask(clientId, { token, offset: at, length: Math.min(DRIVE_PART, end - at + 1) });
      if (stopped) return;
      if (!got || got.error || !got.bytes || got.bytes.byteLength === 0) { controller.error(new Error(got?.error || "nothing read")); return; }
      controller.enqueue(new Uint8Array(got.bytes));
      at += got.bytes.byteLength;
      if (at > end) controller.close();
    },
    // The player moved on (a seek): no more of this range is read.
    cancel() { stopped = true; },
  });
  const headers = { "content-type": type, "accept-ranges": "bytes", "content-length": String(end - start + 1), "cache-control": "no-store" };
  if (range) headers["content-range"] = `bytes ${start}-${end}/${total}`;
  return new Response(body, { status: range ? 206 : 200, headers });
}
