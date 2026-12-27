import { BootHttpError, fetchWithProgress, isRetryableBootError, retryBoot, retryUrl, type FetchWithProgressOptions, type RetryBootOptions } from "../app/boot-fetch.ts";
import { CoreDownloadError, CoreWasmError, type SplitReport } from "./core-split.ts";
import { CORE_RELOAD, needsWasmReload } from "./wasm-assets.ts";

// Cold downloads report at the shared install, once the callers are known.
export function loadHotWasm(url: string, report?: SplitReport, options?: FetchWithProgressOptions, retry?: RetryBootOptions) {
  return loadWasmPart(url, options, retry).catch(error => {
    if (error instanceof CoreWasmError) error.report(report, "hot.demand");
    throw error;
  });
}

async function matchesDigest(bytes: ArrayBuffer, expected: string | null) {
  try {
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, "0")).join("") === expected;
  } catch {
    return false;
  }
}

async function compilePart(stream: ReadableStream<Uint8Array>) {
  try {
    return await WebAssembly.compileStreaming(new Response(stream, { headers: { "Content-Type": "application/wasm" } }));
  } catch (error) {
    // The browser can reject compilation before it takes a reader.
    if (!stream.locked) void stream.cancel().catch(() => undefined);
    throw error;
  }
}

async function readPart(response: Response, expected: string | null) {
  const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!response.body || typeof WebAssembly.compileStreaming !== "function" || mime !== "application/wasm") {
    const bytes = await response.arrayBuffer();
    return { bytes, valid: await matchesDigest(bytes, expected) };
  }

  const [compileStream, hashStream] = response.body.tee();
  const [compiled, checked] = await Promise.allSettled([
    compilePart(compileStream),
    new Response(hashStream).arrayBuffer().then(bytes => matchesDigest(bytes, expected)),
  ]);
  // Only a body read can reject the check. Retry that download after both branches settle.
  if (checked.status === "rejected") throw checked.reason;
  return { compiled, valid: checked.value };
}

export async function loadWasmPart(url: string, options: FetchWithProgressOptions = {}, retry?: RetryBootOptions) {
  const part = new URL(url, globalThis.location?.href);
  const key = part.origin + part.pathname;
  const reload = await needsWasmReload(key);
  if (reload) options = { ...options, init: { ...options.init, cache: "reload" } };
  const result = await retryBoot(async attempt => {
    const response = await fetchWithProgress(retryUrl(url, attempt), options);
    return readPart(response, part.searchParams.get("h"));
  }, retry).catch(cause => {
    const kind = cause instanceof BootHttpError ? "http" : "network";
    if (isRetryableBootError(cause)) throw new CoreDownloadError("Wasm download interrupted", kind);
    throw new CoreWasmError("Could not fetch a Wasm module", kind);
  });
  let kind: "digest" | "compile" = "digest";
  try {
    // A new build may serve unchanged bytes with no-store. The digest identifies the part.
    if (!result.valid) throw new Error("Wasm digest mismatch");
    kind = "compile";
    if (result.compiled?.status === "rejected") throw result.compiled.reason;
    const module = result.compiled ? result.compiled.value : await WebAssembly.compile(result.bytes);
    if (reload) {
      try { await (await caches.open(CORE_RELOAD)).delete(key); } catch { /* Optional cache. */ }
    }
    return module;
  } catch {
    try { await (await caches.open(CORE_RELOAD)).put(key, new Response(null)); } catch { /* Optional cache. */ }
    throw new CoreWasmError("Could not load a Wasm module", kind);
  }
}
