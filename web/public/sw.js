// still.fail's service worker: pushes, drive streaming (`/__drive/<token>`), and immutable built-asset caching
// (`/mbui/*?b=...` and hashed `/assets/*`). HTML documents are never intercepted or cached so WebKit bfcache
// keeps `cache-control: no-store`.
const ASSET_CACHE_PREFIX = "stillfail-assets-";
const ASSET_CACHE = "stillfail-assets-v1";
const VITE_ASSET = /^(\/assets\/[\w.-]+)-[\w-]{8}(\.(?:m?js|css|wasm|woff2?|ttf|png|svg|webp))$/;
const WASM_DELTA_PATHS = new Set(["/mbui/stillfail_web.wasm", "/mbui/core.wasm"]);
const SHA256_HEX = /^[0-9a-f]{64}$/;
const DELTA_MAGIC = [0x53, 0x46, 0x44, 0x45, 0x4c, 0x54, 0x41, 0x31]; // "SFDELTA1"
const DELTA_CHUNK_MAX = 1 << 20;
const DELTA_MAX_OUTPUT = 64 * 1024 * 1024;
const DELTA_STALL_MS = 15_000;
const PROGRESS_CHANNEL = "stillfail-boot-progress";
const PROGRESS_MIN_BYTES = 32 * 1024;
const PROGRESS_MIN_MS = 200;
const TWO32 = 4294967296;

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
 * How long a page is given to say it takes a notice (src/mbui/core.ts answers as soon as its app runs): one that says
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

self.addEventListener("push", (event) => {
  let notice = null;
  try { notice = event.data?.json() ?? null; } catch { /* not ours */ }
  if (!notice || notice.type !== "notice") return;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // (shown by a page of the app looked at, which shows its notices itself: only one whose app says so)
    const looked = pages.filter((page) => page.visibilityState === "visible");
    const answers = await Promise.all(looked.map((page) => noticeAsk(page, { stillfailShowing: 1 })));
    if (answers.some((answer) => answer?.showing === true)) return;
    await self.registration.showNotification(notice.title, { body: notice.body, tag: notice.tag, icon: "/icon-192.png", data: { url: notice.url } });
  })());
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = event.notification.data?.url ?? "/";
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    // (the pages whose app runs, asked all at once, so the click's moment to open a window is not spent waiting on
    // pages that never answer, the sign-in page among them; the focused one first, it is told to open the chat)
    const answers = await Promise.all(pages.map((page) => noticeAsk(page, { stillfailShowing: 1 })));
    const ready = pages.filter((_, i) => answers[i] !== null);
    const focused = ready.find((p) => p.focused);
    const candidates = focused ? [focused, ...ready.filter((p) => p !== focused)] : ready;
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
          if (WASM_DELTA_PATHS.has(pathname)) {
            // Retain activeBuild plus the 1 newest other version (2 total) so slow tabs or delta baselines survive.
            const keepOther = hasActive ? 1 : 2;
            if (stale.length > keepOther) {
              for (const item of stale.slice(0, stale.length - keepOther)) toDelete.push(item.req);
            }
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
  const mbuiVersioned = url.pathname.startsWith("/mbui/") && !url.pathname.endsWith(".br") && Boolean(url.searchParams.get("b"));
  return mbuiVersioned || VITE_ASSET.test(url.pathname);
}

function assetCacheKey(url) {
  if (!url.searchParams.has("r")) return url.href;
  const clean = new URL(url.href);
  clean.searchParams.delete("r");
  return clean.href;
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

async function inflateRawChunk(packed, expectedRawLen) {
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(packed).then(() => writer.close());
  const reader = ds.readable.getReader();
  const parts = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > expectedRawLen) {
        await reader.cancel().catch(() => {});
        throw new Error("inflated chunk exceeds raw_len");
      }
      parts.push(value);
    }
    await writePromise;
  } catch (err) {
    await writePromise.catch(() => {});
    throw err;
  }
  if (total !== expectedRawLen) throw new Error("inflated chunk length mismatch");
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Applies a single-file SFDELTA1 patch (shared/delta.ts protocol) to `oldBytes` using native DecompressionStream. */
async function applySfDelta1(oldBytes, deltaBytes) {
  if (deltaBytes.byteLength < 8) throw new Error("delta too short");
  for (let i = 0; i < 8; i++) {
    if (deltaBytes[i] !== DELTA_MAGIC[i]) throw new Error("bad delta magic");
  }
  const view = new DataView(deltaBytes.buffer, deltaBytes.byteOffset, deltaBytes.byteLength);
  let p = 8;
  const need = (n) => {
    if (p + n > deltaBytes.byteLength) throw new Error("delta header truncated");
  };
  const u32 = () => {
    need(4);
    const v = view.getUint32(p, true);
    p += 4;
    return v;
  };
  const u64 = () => {
    need(8);
    const lo = view.getUint32(p, true);
    const hi = view.getUint32(p + 4, true);
    if (hi > 0x1fffff) throw new Error("delta header u64 too large");
    p += 8;
    return hi * TWO32 + lo;
  };
  const nFiles = u32();
  for (let i = 0; i < nFiles; i++) {
    need(2);
    const nameLen = view.getUint16(p, true);
    p += 2;
    need(nameLen);
    p += nameLen;
  }
  if (u32() !== 0) throw new Error("delta has inflate ranges");
  const oldSize = u64();
  if (oldSize !== oldBytes.byteLength) throw new Error("delta old_size mismatch");
  need(32);
  const oldSha256 = bytesToHex(deltaBytes.subarray(p, p + 32));
  p += 32;
  if (await sha256Hex(oldBytes) !== oldSha256) throw new Error("delta old_sha256 mismatch");
  if (u32() !== 0) throw new Error("delta has deflate ranges");
  const madeSize = u64();
  if (madeSize <= 0 || madeSize > DELTA_MAX_OUTPUT) throw new Error("delta made_size out of bounds");

  let at = p;
  let buf = new Uint8Array(0);
  let pos = 0;
  const nextChunk = async () => {
    if (at + 8 > deltaBytes.byteLength) throw new Error("delta missing end chunk");
    const rawLen = view.getUint32(at, true);
    const packedLen = view.getUint32(at + 4, true);
    at += 8;
    if (rawLen === 0) {
      if (packedLen !== 0 || at !== deltaBytes.byteLength) throw new Error("delta trailing bytes after end chunk");
      return false;
    }
    if (rawLen > DELTA_CHUNK_MAX) throw new Error("delta chunk exceeds 1 MiB");
    if (at + packedLen > deltaBytes.byteLength) throw new Error("delta chunk truncated");
    buf = await inflateRawChunk(deltaBytes.subarray(at, at + packedLen), rawLen);
    at += packedLen;
    pos = 0;
    return true;
  };
  const take = async (max) => {
    while (pos === buf.byteLength) {
      if (!(await nextChunk())) throw new Error("delta stream ended early");
    }
    return Math.min(max, buf.byteLength - pos);
  };

  const out = new Uint8Array(madeSize);
  const ctrl = new Uint8Array(24);
  const ctrlView = new DataView(ctrl.buffer);
  const i64 = (off) => {
    const hi = ctrlView.getInt32(off + 4, true);
    if (hi > 0x1fffff || hi < -0x200000) throw new Error("delta record i64 out of range");
    return hi * TWO32 + ctrlView.getUint32(off, true);
  };
  let o = 0;
  let oldPos = 0;
  const oldLen = oldBytes.byteLength;
  while (o < madeSize) {
    for (let got = 0; got < 24;) {
      const k = await take(24 - got);
      ctrl.set(buf.subarray(pos, pos + k), got);
      pos += k;
      got += k;
    }
    const x = i64(0);
    const y = i64(8);
    const z = i64(16);
    if (x < 0 || y < 0) throw new Error("delta record negative length");
    if (x > madeSize - o || y > madeSize - o - x) throw new Error("delta record past made_size");
    for (let left = x; left > 0;) {
      const k = await take(left);
      if (oldPos >= 0 && oldPos + k <= oldLen) {
        for (let i = 0; i < k; i++) out[o + i] = (buf[pos + i] + oldBytes[oldPos + i]) & 0xff;
      } else {
        for (let i = 0; i < k; i++) {
          const idx = oldPos + i;
          out[o + i] = (buf[pos + i] + (idx >= 0 && idx < oldLen ? oldBytes[idx] : 0)) & 0xff;
        }
      }
      pos += k;
      o += k;
      oldPos += k;
      left -= k;
    }
    for (let left = y; left > 0;) {
      const k = await take(left);
      out.set(buf.subarray(pos, pos + k), o);
      pos += k;
      o += k;
      left -= k;
    }
    oldPos += z;
  }
  if (pos !== buf.byteLength || await nextChunk()) throw new Error("delta stream past made_size");
  return out;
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
  if (!WASM_DELTA_PATHS.has(url.pathname)) return true;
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
    if (typeof BroadcastChannel === "function") bc = new BroadcastChannel(PROGRESS_CHANNEL);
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
      bc.postMessage(total !== undefined ? { ...progressMeta, loaded, total } : { ...progressMeta, loaded });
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
  if (!WASM_DELTA_PATHS.has(url.pathname)) return null;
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
        withHash = { req, hash: h };
        break;
      }
      if (!withoutHash) withoutHash = { req, hash: null };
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
      const store = cache.put(key, copy).catch(() => {});
      if (typeof event.waitUntil === "function") event.waitUntil(store);
      else void store;
      return reused;
    }
    // Path B: fetch SFDELTA1 patch from /releases/web-deltas/ with per-chunk 15s stall timeout and reconstruct + verify SHA-256.
    if (typeof DecompressionStream !== "function") return null;
    const baseName = url.pathname === "/mbui/core.wasm" ? "core" : "stillfail_web";
    const channelName = baseName === "core" ? "core" : "app";
    const progressMeta = { channel: channelName, url: key, build: url.searchParams.get("b") || "", delta: true };
    const deltaUrl = `${url.origin}/releases/web-deltas/${baseName}-${fromSha.slice(0, 16)}-to-${toSha.slice(0, 16)}.delta`;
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
        stallTimer = setTimeout(() => controller.abort(new Error("delta stalled")), DELTA_STALL_MS);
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
    const reconstructed = await applySfDelta1(oldBytes, deltaBytes);
    if (await sha256Hex(reconstructed) !== toSha) return null;
    const wasmRes = makeWasmResponse(reconstructed);
    const copy = wasmRes.clone();
    const store = cache.put(key, copy).catch(() => {});
    if (typeof event.waitUntil === "function") event.waitUntil(store);
    else void store;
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
  const isRetry = url.searchParams.has("r");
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
    const timer = setTimeout(() => resolve({ error: "timeout" }), 60_000);
    channel.port1.onmessage = (event) => { clearTimeout(timer); resolve(event.data); };
    page.postMessage({ stillfailDrive: 1, ...message }, [channel.port2]);
  });
}

/** The page that opened `token` (the one asking, else any of the app's) answers for its bytes. */
async function ask(clientId, message) {
  const own = clientId ? await self.clients.get(clientId) : null;
  const pages = own ? [own] : await self.clients.matchAll({ type: "window" });
  for (const page of pages) {
    const answer = await askPage(page, message);
    if (!answer.unknown) return answer;
  }
  return { error: "gone" };
}

/** A 206 with the range asked for (all of it, 200, when none was), its bytes asked for as they are read. */
async function driveAnswer(event, url) {
  const token = url.pathname.slice("/__drive/".length);
  const total = Number(url.searchParams.get("n"));
  const type = url.searchParams.get("t") || "application/octet-stream";
  const clientId = event.clientId || event.resultingClientId;
  if (!Number.isSafeInteger(total) || total < 0) return new Response(null, { status: 400 });
  const range = /^bytes=(\d*)-(\d*)$/.exec(event.request.headers.get("range") || "");
  let start = 0;
  let end = total - 1;
  if (range) {
    if (range[1] === "" && range[2] !== "") start = Math.max(0, total - Number(range[2]));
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
      if (got.error || !got.bytes || got.bytes.byteLength === 0) { controller.error(new Error(got.error || "nothing read")); return; }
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
