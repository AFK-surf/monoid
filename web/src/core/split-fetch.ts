import { fetchWithProgress, isRetryableBootError, retryBoot, retryUrl, type FetchWithProgressOptions, type RetryBootOptions } from "../app/boot-fetch.ts";
import { CoreDownloadError, CoreWasmError } from "./core-split.ts";

// Even a rejected response can live in the HTTP cache for a year. Remember just the
// failed part across a manual reload. These keys never grow with the number of builds.
const CORE_RELOAD = "stillfail-core-reload";
export async function loadWasmPart(url: string, options: FetchWithProgressOptions = {}, retry?: RetryBootOptions) {
  const part = new URL(url, globalThis.location?.href);
  const key = part.origin + part.pathname;
  let reload = true;
  try {
    reload = !!await caches.match(key, { cacheName: CORE_RELOAD });
  } catch { /* No persistent retry marker available. Use the network. */ }
  if (reload) options = { ...options, init: { ...options.init, cache: "reload" } };
  const bytes = await retryBoot(async attempt => {
    const response = await fetchWithProgress(retryUrl(url, attempt), options);
    return response.arrayBuffer();
  }, retry).catch(cause => {
    if (isRetryableBootError(cause)) throw new CoreDownloadError("Wasm download interrupted", { cause });
    throw new CoreWasmError("Could not fetch a Wasm module", { cause });
  });
  try {
    // A new build may serve unchanged bytes with no-store. The digest identifies the part.
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("");
    if (hash !== part.searchParams.get("h")) throw new Error("Wasm digest mismatch");
    const module = await WebAssembly.compile(bytes);
    if (reload) {
      try { await (await caches.open(CORE_RELOAD)).delete(key); } catch { /* Optional cache. */ }
    }
    return module;
  } catch (cause) {
    try { await (await caches.open(CORE_RELOAD)).put(key, new Response(null)); } catch { /* Optional cache. */ }
    throw new CoreWasmError("Could not load a Wasm module", { cause });
  }
}
