// Use the same package and SHA-256 on the page, in the worker and in Cache Storage.
declare const __APP_VERSION__: string;
declare const __APP_WASM_HASHES__: Record<string, string> | undefined;
declare const __WASM_SPLIT__: "off" | "beta" | "local";

// A rejected response can stay in the HTTP cache for a year. The preload and
// the loader must both bypass it if the marker exists or we cannot check it.
export const CORE_RELOAD = "stillfail-core-reload";
export async function needsWasmReload(key: string): Promise<boolean> {
  try {
    return await caches.match(key, { cacheName: CORE_RELOAD }) !== undefined;
  } catch {
    return true;
  }
}

export function appWasmHash(name: string): string | null {
  if (typeof __APP_WASM_HASHES__ !== "object" || __APP_WASM_HASHES__ === null) return null;
  const hash = __APP_WASM_HASHES__[name];
  return typeof hash === "string" && /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

export function appFile(name: string, version = __APP_VERSION__): string {
  const hash = appWasmHash(name);
  return `/mbui/${name}?b=${version}` + (hash ? `&h=${hash}` : "");
}

function complete(name: string): boolean {
  return ["", ".hot", ".cold"].every(part => appWasmHash(name + part + ".wasm") !== null);
}

// Stable can serve the very same files as Beta. Check the origin in both the page and its worker.
function useSplit(name: string, jspi: boolean): boolean {
  if (!jspi || typeof __WASM_SPLIT__ === "undefined") return false;
  const here = globalThis.location;
  if (__WASM_SPLIT__ === "local") {
    // Only explicit loopback builds can compare one split module with two.
    return (here?.protocol === "http:" || here?.protocol === "https:") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(here.hostname) && complete(name);
  }
  return __WASM_SPLIT__ === "beta" && here?.origin === "https://app.youdid.wtf" &&
    complete("core") && complete("stillfail_web");
}

export function coreWasmName(jspi: boolean): "core.hot.wasm" | "core.wasm" {
  return useSplit("core", jspi) ? "core.hot.wasm" : "core.wasm";
}

export function appWasmName(jspi: boolean): "stillfail_web.hot.wasm" | "stillfail_web.wasm" {
  return useSplit("stillfail_web", jspi) ? "stillfail_web.hot.wasm" : "stillfail_web.wasm";
}
